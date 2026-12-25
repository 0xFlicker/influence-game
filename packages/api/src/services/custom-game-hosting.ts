import { randomUUID } from "node:crypto";
import { and, eq, or } from "drizzle-orm";
import {
  DEFAULT_CONVERSATION_POLICY,
  HouseCastCapacityError,
  MAX_NEW_GAME_PLAYERS,
  MAX_NEW_GAME_ROUNDS,
  MIN_NEW_GAME_PLAYERS,
  MIN_NEW_GAME_ROUNDS,
  getHousePersonaDetails,
  getHousePortraitGender,
  pickHouseCast,
  resolveFormatManifest,
  resolveProviderManifestFromGameConfig,
  type Personality,
} from "@influence/engine";
import { enabledGameKinds } from "@influence/engine/game-availability";
import {
  CUSTOM_GAME_RECOVERY_GRACE_HOURS,
  quoteCustomGameHostCredits,
} from "@influence/engine/game-model-routing";
import { CURRENT_EMPOWER_REVOTE_VERSION } from "@influence/engine/empower-revote-rules";
import { parseGameVisibility } from "@influence/engine/game-visibility";
import { houseFullBodyUrl, housePortraitUrl } from "@influence/engine/house-character-art";
import { CURRENT_INFLUENCE_DECISION_CONTRACT_VERSION } from "@influence/engine/influence-decision-speech";
import { CURRENT_INFLUENCE_GAME_SCHEMA_VERSION } from "@influence/engine/influence-game-schema";
import { forecastRetrospectiveBudget } from "@influence/engine/retrospective-budget";
import {
  WEREWOLF_PRESETS,
  replayWerewolf,
  werewolfConfig,
  type WerewolfPreset,
  type WerewolfSetup,
} from "@influence/engine/werewolf";
import { schema, type DrizzleDB } from "../db/index.js";
import { userHasAnyRole } from "../db/rbac.js";
import { generateUniqueSlug } from "../lib/slug.js";
import { getPersistedGameEvents } from "./game-event-read-model.js";
import { validateGameStartReadiness } from "./game-lifecycle.js";
import { purgeGameMemoryIndex } from "./game-memory-index.js";
import {
  creationModelRouting,
  GameModelRoutingError,
} from "./game-model-routing.js";
import {
  buildStandardOnlyExcludedCatalogIds,
  resolveEffectiveGameDefaultRouting,
} from "./model-policy-settings.js";
import { requestGameStart } from "./game-ownership.js";
import { getPersistedGameProjection } from "./game-projection-read-model.js";
import { ordinaryGameFilter } from "./game-visibility.js";
import { tryRefreshGameWatchStateSummary } from "./game-watch-state-summary.js";
import {
  parseCustomHostBilling,
  refundFrontierSeatsOnGameCancelled,
  type CustomHostBillingMetadata,
} from "./frontier-seat-billing.js";
import { readHouseCreditWallet } from "./house-credits.js";
import {
  lockWaitingGameForRosterWrite,
  OwnedSeatProjectionError,
} from "./owned-seat-projection.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";
import {
  currentCaptureVersionFields,
  initialGameTranscriptStateValues,
} from "./transcript-capture.js";
import { readWerewolfEvents, WerewolfGameError } from "./werewolf-games.js";
import {
  createWerewolfLobby,
  fillWerewolfLobby,
  startWerewolfLobby,
} from "./werewolf-lobbies.js";

export class CustomGameHostingError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 402 | 403 | 404 | 409 | 503 = 400,
    public readonly code?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CustomGameHostingError";
  }
}

export interface CustomGameQuote {
  gameKind: "influence" | "werewolf";
  playerCount: number;
  quotedCredits: number;
  standardPlayerCredits: number;
  operatorExempt: boolean;
  recoveryGraceHours: number;
  roomDefaultModel: {
    catalogId: string;
    displayName: string;
    isCustomOverride: boolean;
  };
  wallet: {
    totalCredits: number;
    monthlyBalance: number;
    purchasedGrant: number;
  };
  canAfford: boolean;
}

export async function quoteSelfServeCustomGame(
  db: DrizzleDB,
  userId: string,
  input: {
    gameKind: "influence" | "werewolf";
    playerCount: number;
  },
): Promise<CustomGameQuote> {
  if (input.gameKind === "werewolf") {
    if (!Number.isInteger(input.playerCount) || input.playerCount < 6 || input.playerCount > 8) {
      throw new CustomGameHostingError(
        "Werewolf custom games currently support 6 to 8 players.",
        400,
      );
    }
  } else {
    if (
      !Number.isInteger(input.playerCount) ||
      input.playerCount < MIN_NEW_GAME_PLAYERS ||
      input.playerCount > MAX_NEW_GAME_PLAYERS
    ) {
      throw new CustomGameHostingError(
        `Influence custom games support ${MIN_NEW_GAME_PLAYERS} to ${MAX_NEW_GAME_PLAYERS} players.`,
        400,
      );
    }
  }

  const [privileged, wallet, defaults] = await Promise.all([
    userHasAnyRole(db, userId, ["admin", "sysop"]),
    readHouseCreditWallet(db, userId, { ledgerLimit: 0 }),
    resolveEffectiveGameDefaultRouting(db, input.gameKind),
  ]);
  const standardPlayerCredits = quoteCustomGameHostCredits({
    gameKind: input.gameKind,
    playerCount: input.playerCount,
  });
  const quotedCredits = privileged ? 0 : standardPlayerCredits;

  return {
    gameKind: input.gameKind,
    playerCount: input.playerCount,
    quotedCredits,
    standardPlayerCredits,
    operatorExempt: privileged,
    recoveryGraceHours: CUSTOM_GAME_RECOVERY_GRACE_HOURS,
    roomDefaultModel: {
      catalogId: defaults.primaryCatalogId,
      displayName: defaults.primaryDisplayName,
      isCustomOverride: defaults.isCustomOverride,
    },
    wallet: {
      totalCredits: wallet.totalCredits,
      monthlyBalance: wallet.monthlyBalance,
      purchasedGrant: wallet.purchasedGrant,
    },
    canAfford: privileged || wallet.totalCredits >= quotedCredits,
  };
}

export type CustomGameModelRule = "all" | "standard_only";

export interface CreateSelfServeCustomGameInput {
  gameKind: "influence" | "werewolf";
  visibility?: unknown;
  modelRule?: CustomGameModelRule;
  // Influence options
  playerCount?: number;
  maxRounds?: number | "auto";
  formatManifest?: unknown;
  personaPool?: unknown;
  fillStrategy?: unknown;
  // Werewolf options
  preset?: WerewolfPreset;
  setup?: WerewolfSetup;
  maxDays?: number;
  // Explicitly rejected for non-operators in Slice 1C (text-only self-serve)
  audioMode?: boolean;
  visualMode?: boolean;
  modelRouting?: unknown;
  providerManifest?: unknown;
}

export async function createSelfServeCustomGame(
  db: DrizzleDB,
  userId: string,
  input: CreateSelfServeCustomGameInput,
) {
  if (input.gameKind !== "influence" && input.gameKind !== "werewolf") {
    throw new CustomGameHostingError("gameKind must be 'influence' or 'werewolf'.", 400);
  }
  if (!enabledGameKinds().includes(input.gameKind)) {
    throw new CustomGameHostingError(`${input.gameKind} creation is currently unavailable.`, 403);
  }

  const privileged = await userHasAnyRole(db, userId, ["admin", "sysop"]);

  if (input.audioMode === true || input.visualMode === true) {
    throw new CustomGameHostingError(
      "Self-serve custom games are currently text-only. Live audio and visual production upgrades are coming in a later phase.",
      403,
      "text_only_custom_games",
    );
  }
  if (
    !privileged &&
    (input.modelRouting !== undefined || input.providerManifest !== undefined)
  ) {
    throw new CustomGameHostingError(
      "Game-wide model routing overrides require operator access. Players choose models per character.",
      403,
    );
  }

  let visibility: "public" | "unlisted";
  try {
    visibility = parseGameVisibility(input.visibility);
  } catch {
    throw new CustomGameHostingError("Game visibility must be public or unlisted.", 400);
  }

  const modelRule: CustomGameModelRule =
    input.modelRule === undefined ? "all" : input.modelRule;
  if (modelRule !== "all" && modelRule !== "standard_only") {
    throw new CustomGameHostingError(
      "modelRule must be 'all' or 'standard_only'.",
      400,
    );
  }

  const resolvedDefaults = await resolveEffectiveGameDefaultRouting(db, input.gameKind);
  const serverModelRouting = {
    version: 1 as const,
    defaultManifest: resolvedDefaults.defaultManifest,
    houseManifest: resolvedDefaults.houseManifest,
    excludedCatalogIds:
      modelRule === "standard_only"
        ? buildStandardOnlyExcludedCatalogIds({
            defaultManifest: resolvedDefaults.defaultManifest,
            houseManifest: resolvedDefaults.houseManifest,
            tierOverrides: resolvedDefaults.tierOverrides,
          })
        : [],
    overrides: {},
  };

  if (input.gameKind === "werewolf") {
    const preset: WerewolfPreset =
      input.preset ??
      (input.setup?.wolves === 1 ? "one_wolf" : "two_wolves");
    if (preset !== "one_wolf" && preset !== "two_wolves") {
      throw new CustomGameHostingError("Choose a valid Werewolf preset (one_wolf or two_wolves).", 400);
    }
    let rules;
    try {
      rules = werewolfConfig(preset, input.maxDays ?? 10, input.setup);
    } catch (error) {
      throw new CustomGameHostingError(
        error instanceof Error ? error.message : "Invalid Werewolf village configuration.",
        400,
      );
    }
    const playerCount = rules.setup?.playerCount ?? WEREWOLF_PRESETS[preset].players;
    const quote = await quoteSelfServeCustomGame(db, userId, {
      gameKind: "werewolf",
      playerCount,
    });
    if (!quote.canAfford) {
      throw new CustomGameHostingError(
        `Insufficient House Credits to host a ${playerCount}-player Werewolf game (need ${quote.quotedCredits} cr, have ${quote.wallet.totalCredits} cr).`,
        402,
        "insufficient_credits",
        {
          requiredCredits: quote.quotedCredits,
          availableCredits: quote.wallet.totalCredits,
        },
      );
    }

    const customHostBilling: CustomHostBillingMetadata = {
      version: 1,
      hostUserId: userId,
      gameKind: "werewolf",
      playerCount,
      quotedCredits: quote.quotedCredits,
      operatorExempt: quote.operatorExempt,
    };

    try {
      const lobby = await createWerewolfLobby(db, userId, {
        visibility,
        preset,
        ...(rules.setup ? { setup: rules.setup } : {}),
        maxDays: rules.maxDays,
        personaPool: input.personaPool,
        fillStrategy: input.fillStrategy,
        audioMode: false,
        visualMode: false,
        modelRouting: serverModelRouting,
        allowServerResolvedRouting: true,
        customHostBilling,
        customModelRule: modelRule,
      });
      await refreshPublicProjectionsBestEffort(db, {
        kind: "game_changed",
        gameId: lobby.id,
        gameSlug: lobby.slug,
      });
      return {
        id: lobby.id,
        slug: lobby.slug,
        gameKind: "werewolf" as const,
        playerCount,
        quotedCredits: quote.quotedCredits,
        operatorExempt: quote.operatorExempt,
        recoveryGraceHours: CUSTOM_GAME_RECOVERY_GRACE_HOURS,
        status: "waiting" as const,
      };
    } catch (error) {
      if (error instanceof WerewolfGameError) {
        throw new CustomGameHostingError(error.message, error.status);
      }
      if (error instanceof GameModelRoutingError) {
        throw new CustomGameHostingError(error.message, error.status);
      }
      throw error;
    }
  }

  // Influence custom game
  const playerCount = input.playerCount ?? 8;
  const quote = await quoteSelfServeCustomGame(db, userId, {
    gameKind: "influence",
    playerCount,
  });
  if (!quote.canAfford) {
    throw new CustomGameHostingError(
      `Insufficient House Credits to host a ${playerCount}-player Influence game (need ${quote.quotedCredits} cr, have ${quote.wallet.totalCredits} cr).`,
      402,
      "insufficient_credits",
      {
        requiredCredits: quote.quotedCredits,
        availableCredits: quote.wallet.totalCredits,
      },
    );
  }

  if (
    input.maxRounds !== undefined &&
    input.maxRounds !== "auto" &&
    (typeof input.maxRounds !== "number" ||
      !Number.isInteger(input.maxRounds) ||
      input.maxRounds < MIN_NEW_GAME_ROUNDS ||
      input.maxRounds > MAX_NEW_GAME_ROUNDS)
  ) {
    throw new CustomGameHostingError(
      `maxRounds must be "auto" or an integer between ${MIN_NEW_GAME_ROUNDS} and ${MAX_NEW_GAME_ROUNDS}.`,
      400,
    );
  }

  const computedMaxRounds =
    input.maxRounds === "auto" || input.maxRounds === undefined
      ? Math.max(10, playerCount - 4 + 3 + 2)
      : input.maxRounds;

  let modelRouting;
  try {
    modelRouting = await creationModelRouting(
      db,
      userId,
      { modelRouting: serverModelRouting },
      { gameKind: "influence", allowServerResolvedRouting: true },
    );
  } catch (error) {
    throw new CustomGameHostingError(
      error instanceof Error ? error.message : "Invalid model settings",
      error instanceof GameModelRoutingError ? error.status : 400,
    );
  }

  let frozenFormatManifest;
  try {
    frozenFormatManifest = resolveFormatManifest(input.formatManifest);
  } catch (error) {
    throw new CustomGameHostingError(
      error instanceof Error ? error.message : "Invalid format manifest",
      400,
    );
  }

  const customHostBilling: CustomHostBillingMetadata = {
    version: 1,
    hostUserId: userId,
    gameKind: "influence",
    playerCount,
    quotedCredits: quote.quotedCredits,
    operatorExempt: quote.operatorExempt,
  };

  const config = {
    conversationPolicy: { ...DEFAULT_CONVERSATION_POLICY },
    maxRounds: computedMaxRounds,
    minPlayers: MIN_NEW_GAME_PLAYERS,
    maxPlayers: playerCount,
    modelRouting,
    serviceTier: "flex",
    retrospectiveForecast: forecastRetrospectiveBudget(
      "influence",
      playerCount,
      modelRouting.defaultManifest,
    ),
    personaPool: Array.isArray(input.personaPool) ? input.personaPool : [],
    fillStrategy: typeof input.fillStrategy === "string" ? input.fillStrategy : "balanced",
    visibility,
    slotType: "all_ai",
    audioMode: false,
    visualMode: false,
    visualFailurePolicy: "best_effort",
    formatManifest: frozenFormatManifest,
    empowerRevoteVersion: CURRENT_EMPOWER_REVOTE_VERSION,
    decisionContractVersion: CURRENT_INFLUENCE_DECISION_CONTRACT_VERSION,
    gameSchemaVersion: CURRENT_INFLUENCE_GAME_SCHEMA_VERSION,
    customHostBilling,
    customModelRule: modelRule,
  };

  const gameId = randomUUID();
  const slug = await generateUniqueSlug(async (candidate) => {
    const existing = await db
      .select({ id: schema.games.id })
      .from(schema.games)
      .where(eq(schema.games.slug, candidate));
    return existing.length > 0;
  });

  await db.transaction(async (tx) => {
    await tx.insert(schema.games).values({
      id: gameId,
      slug,
      gameKind: "influence",
      trackType: "custom",
      config: JSON.stringify(config),
      status: "waiting",
      ...currentCaptureVersionFields(),
      minPlayers: MIN_NEW_GAME_PLAYERS,
      maxPlayers: playerCount,
      createdById: userId,
    });
    await tx.insert(schema.gameTranscriptStates).values(
      initialGameTranscriptStateValues(gameId),
    );
  });

  await tryRefreshGameWatchStateSummary(db, gameId, "game_created");
  await refreshPublicProjectionsBestEffort(db, {
    kind: "game_changed",
    gameId,
    gameSlug: slug,
  });

  return {
    id: gameId,
    slug,
    gameKind: "influence" as const,
    playerCount,
    quotedCredits: quote.quotedCredits,
    operatorExempt: quote.operatorExempt,
    recoveryGraceHours: CUSTOM_GAME_RECOVERY_GRACE_HOURS,
    status: "waiting" as const,
  };
}

async function lookupGame(db: DrizzleDB, idOrSlug: string) {
  const [game] = await db
    .select()
    .from(schema.games)
    .where(
      and(
        ordinaryGameFilter(),
        or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)),
      ),
    )
    .limit(1);
  return game ?? null;
}

export async function readCustomGameHostStatus(
  db: DrizzleDB,
  userId: string,
  gameIdOrSlug: string,
) {
  const game = await lookupGame(db, gameIdOrSlug);
  if (!game) {
    throw new CustomGameHostingError("Game not found", 404);
  }
  const config = JSON.parse(game.config) as Record<string, unknown>;
  const billing = parseCustomHostBilling(config);
  const isHost = Boolean(
    billing &&
      billing.hostUserId === userId &&
      game.createdById === userId &&
      game.trackType === "custom",
  );
  if (!isHost) {
    return {
      isHost: false,
      gameId: game.id,
      gameKind: game.gameKind,
      status: game.status,
      quotedCredits: 0,
      operatorExempt: false,
      canFill: false,
      canStart: false,
      canCancel: false,
      availableCredits: 0,
      canAfford: false,
      playerCount: game.maxPlayers,
      currentPlayers: 0,
      recoveryGraceHours: CUSTOM_GAME_RECOVERY_GRACE_HOURS,
    };
  }

  const [wallet, seatCount] = await Promise.all([
    readHouseCreditWallet(db, userId, { ledgerLimit: 0 }),
    game.gameKind === "werewolf"
      ? db
          .select({ id: schema.werewolfLobbySeats.id })
          .from(schema.werewolfLobbySeats)
          .where(eq(schema.werewolfLobbySeats.gameId, game.id))
          .then((rows) => rows.length)
      : db
          .select({ id: schema.gamePlayers.id })
          .from(schema.gamePlayers)
          .where(eq(schema.gamePlayers.gameId, game.id))
          .then((rows) => rows.length),
  ]);

  const isWaiting = game.status === "waiting";
  const canAfford = billing!.operatorExempt || wallet.totalCredits >= billing!.quotedCredits;
  const openSeats = Math.max(0, game.maxPlayers - seatCount);
  const readyToStart =
    game.gameKind === "werewolf"
      ? seatCount === game.maxPlayers
      : seatCount >= game.minPlayers;

  return {
    isHost: true,
    gameId: game.id,
    gameKind: game.gameKind,
    status: game.status,
    quotedCredits: billing!.quotedCredits,
    operatorExempt: billing!.operatorExempt,
    canFill: isWaiting && openSeats > 0,
    canStart: isWaiting && readyToStart && canAfford,
    canCancel: isWaiting,
    availableCredits: wallet.totalCredits,
    canAfford,
    playerCount: game.maxPlayers,
    currentPlayers: seatCount,
    recoveryGraceHours: CUSTOM_GAME_RECOVERY_GRACE_HOURS,
  };
}

function assertSelfServeHostAccess(
  game: typeof schema.games.$inferSelect,
  userId: string,
  action: string,
): CustomHostBillingMetadata {
  const config = JSON.parse(game.config) as Record<string, unknown>;
  const billing = parseCustomHostBilling(config);
  if (
    !billing ||
    billing.hostUserId !== userId ||
    game.createdById !== userId ||
    game.trackType !== "custom"
  ) {
    throw new CustomGameHostingError(
      `Only the host of this custom game can ${action} it.`,
      403,
    );
  }
  return billing;
}

export async function fillSelfServeCustomGame(
  db: DrizzleDB,
  userId: string,
  gameIdOrSlug: string,
) {
  const game = await lookupGame(db, gameIdOrSlug);
  if (!game) throw new CustomGameHostingError("Game not found", 404);
  assertSelfServeHostAccess(game, userId, "fill");

  if (game.status !== "waiting") {
    throw new CustomGameHostingError("Game is not in waiting status.", 400);
  }

  if (game.gameKind === "werewolf") {
    try {
      const filled = await fillWerewolfLobby(db, game.id);
      await refreshPublicProjectionsBestEffort(db, {
        kind: "game_changed",
        gameId: game.id,
        gameSlug: game.slug,
      });
      return filled;
    } catch (error) {
      if (error instanceof WerewolfGameError) {
        throw new CustomGameHostingError(error.message, error.status);
      }
      throw error;
    }
  }

  const config = JSON.parse(game.config) as Record<string, unknown>;
  const resolvedModelSelection = resolveProviderManifestFromGameConfig(config)[0]!;
  const addedPlayers: Array<{ id: string; name: string; archetype: string }> = [];
  let totalPlayers = 0;

  try {
    await db.transaction(async (tx) => {
      const lockedGame = await lockWaitingGameForRosterWrite(tx, game.id);
      const currentPlayers = await tx
        .select()
        .from(schema.gamePlayers)
        .where(eq(schema.gamePlayers.gameId, game.id));
      const actualSlots = lockedGame.maxPlayers - currentPlayers.length;
      if (actualSlots <= 0) {
        totalPlayers = currentPlayers.length;
        return;
      }
      const currentPersonas = currentPlayers.map(
        (player) =>
          JSON.parse(player.persona) as {
            name: string;
            personaKey?: Personality;
            personality?: Personality;
          },
      );
      const existingNames = currentPersonas.map((p) => p.name);
      const existingArchetypes = currentPersonas.map(
        (p) => p.personaKey ?? p.personality ?? "strategic",
      );
      const cast = pickHouseCast(actualSlots, {
        excludeNames: existingNames,
        excludeArchetypes: existingArchetypes,
      });

      const rowsToInsert: Array<typeof schema.gamePlayers.$inferInsert> = [];
      for (let i = 0; i < actualSlots; i++) {
        const { name, personality: archetype } = cast[i]!;
        const defaults = getHousePersonaDetails(archetype);
        const playerId = randomUUID();
        const persona = {
          name,
          gender: getHousePortraitGender(name, archetype),
          avatarUrl: housePortraitUrl(name, archetype),
          fullBodyReferenceUrl: houseFullBodyUrl(name, archetype),
          personality: archetype,
          strategyHints: defaults.strategyHints,
          personaKey: archetype,
          personalityBlurb: defaults.personalityBlurb,
        };
        const agentCfg = {
          ...(!config.modelRouting && { model: resolvedModelSelection.modelId }),
          temperature: 0.9,
        };
        rowsToInsert.push({
          id: playerId,
          gameId: game.id,
          userId: null,
          persona: JSON.stringify(persona),
          agentConfig: JSON.stringify(agentCfg),
        });
        addedPlayers.push({ id: playerId, name, archetype });
      }
      if (rowsToInsert.length > 0) {
        await tx.insert(schema.gamePlayers).values(rowsToInsert);
      }
      totalPlayers = currentPlayers.length + addedPlayers.length;
    });
  } catch (error) {
    if (error instanceof HouseCastCapacityError) {
      throw new CustomGameHostingError(error.message, 409);
    }
    if (error instanceof OwnedSeatProjectionError) {
      throw new CustomGameHostingError(error.message, 409);
    }
    throw error;
  }

  if (addedPlayers.length === 0) {
    throw new CustomGameHostingError("Game is already full.", 400);
  }

  await tryRefreshGameWatchStateSummary(db, game.id, "players_filled");
  await refreshPublicProjectionsBestEffort(db, {
    kind: "game_changed",
    gameId: game.id,
    gameSlug: game.slug,
  });

  return {
    filled: addedPlayers.length,
    totalPlayers,
    maxPlayers: game.maxPlayers,
    players: addedPlayers,
  };
}

export async function startSelfServeCustomGame(
  db: DrizzleDB,
  userId: string,
  gameIdOrSlug: string,
) {
  const game = await lookupGame(db, gameIdOrSlug);
  if (!game) throw new CustomGameHostingError("Game not found", 404);
  assertSelfServeHostAccess(game, userId, "start");

  if (game.status !== "waiting") {
    throw new CustomGameHostingError("Game can only be started from waiting status.", 400);
  }

  if (game.gameKind === "werewolf") {
    try {
      const started = await startWerewolfLobby(db, game.id);
      await refreshPublicProjectionsBestEffort(db, {
        kind: "game_changed",
        gameId: game.id,
        gameSlug: game.slug,
      });
      return { ...started, status: "in_progress" as const };
    } catch (error) {
      if (error instanceof WerewolfGameError) {
        throw new CustomGameHostingError(
          error.message,
          error.status,
          error.status === 402 ? "insufficient_credits" : undefined,
        );
      }
      if (error instanceof GameModelRoutingError) {
        throw new CustomGameHostingError(error.message, error.status);
      }
      throw error;
    }
  }

  const currentPlayers = await db
    .select()
    .from(schema.gamePlayers)
    .where(eq(schema.gamePlayers.gameId, game.id));
  if (currentPlayers.length < game.minPlayers) {
    throw new CustomGameHostingError(
      `Not enough players. Need at least ${game.minPlayers}, have ${currentPlayers.length}.`,
      400,
    );
  }

  const readiness = await validateGameStartReadiness(db, game.id);
  if (readiness.error) {
    const status =
      readiness.code === "deployment_admission_closed" ||
      readiness.code === "provider_admission_closed"
        ? 409
        : readiness.code === "deployment_admission_unavailable" ||
            readiness.code === "provider_admission_unavailable"
          ? 503
          : 503;
    throw new CustomGameHostingError(readiness.error, status, readiness.code);
  }

  const requested = await requestGameStart(db, game.id);
  if (!requested.ok) {
    throw new CustomGameHostingError(
      requested.error,
      requested.statusCode,
      requested.code,
    );
  }

  await tryRefreshGameWatchStateSummary(db, game.id, "game_start_requested");
  await refreshPublicProjectionsBestEffort(db, {
    kind: "game_changed",
    gameId: game.id,
    gameSlug: game.slug,
  });

  return {
    id: game.id,
    slug: game.slug,
    status: "in_progress" as const,
    players: currentPlayers.length,
  };
}

export async function cancelSelfServeCustomLobby(
  db: DrizzleDB,
  userId: string,
  gameIdOrSlug: string,
) {
  const game = await lookupGame(db, gameIdOrSlug);
  if (!game) throw new CustomGameHostingError("Game not found", 404);
  assertSelfServeHostAccess(game, userId, "cancel");

  const cancelled = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(schema.games)
      .where(and(ordinaryGameFilter(), eq(schema.games.id, game.id)))
      .for("update");
    if (!locked) {
      throw new CustomGameHostingError("Game not found", 404);
    }
    if (locked.status !== "waiting") {
      throw new CustomGameHostingError(
        `Only waiting lobbies can be cancelled by the host. Running or suspended games remain protected during the ${CUSTOM_GAME_RECOVERY_GRACE_HOURS}-hour operator recovery window.`,
        409,
        "lobby_already_started",
      );
    }
    const endedAt = new Date().toISOString();
    await tx
      .update(schema.games)
      .set({ status: "cancelled", endedAt })
      .where(eq(schema.games.id, locked.id));
    // Safety belt: refund any reservations if somehow present on a waiting game.
    await refundFrontierSeatsOnGameCancelled(tx, {
      gameId: locked.id,
      reason: "host_cancelled_waiting_lobby",
    });
    return { id: locked.id, slug: locked.slug, status: "cancelled" as const };
  });

  await tryRefreshGameWatchStateSummary(db, game.id, "game_cancelled");
  await refreshPublicProjectionsBestEffort(db, {
    kind: "game_changed",
    gameId: game.id,
    gameSlug: game.slug,
  });

  return cancelled;
}

/**
 * Explicit operator override to cancel a suspended/waiting game immediately
 * (without waiting out the 24-hour recovery grace window) and refund 100% of
 * its open House Credit reservations.
 */
export async function operatorReleaseSuspendedGameCredits(
  db: DrizzleDB,
  gameIdOrSlug: string,
  reason = "operator_credit_release",
) {
  const game = await lookupGame(db, gameIdOrSlug);
  if (!game) throw new CustomGameHostingError("Game not found", 404);

  const result = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(schema.games)
      .where(and(ordinaryGameFilter(), eq(schema.games.id, game.id)))
      .for("update");
    if (!locked) throw new CustomGameHostingError("Game not found", 404);
    if (!["waiting", "suspended"].includes(locked.status)) {
      throw new CustomGameHostingError(
        "Operator credit release only applies to waiting or suspended games.",
        409,
      );
    }

    const [settlementRow] = await tx
      .select({ gameId: schema.gameCompletionSettlements.gameId })
      .from(schema.gameCompletionSettlements)
      .where(eq(schema.gameCompletionSettlements.gameId, locked.id))
      .limit(1);
    if (settlementRow) {
      throw new CustomGameHostingError(
        "This game already has a completion settlement; recover completion instead of refunding.",
        409,
      );
    }

    if (locked.gameKind === "werewolf") {
      const events = await readWerewolfEvents(tx, locked.id);
      if (events.length > 0) {
        let replayed: ReturnType<typeof replayWerewolf>;
        try {
          replayed = replayWerewolf(events);
        } catch {
          throw new CustomGameHostingError(
            "Canonical Werewolf history could not be validated; inspect/repair history before releasing credits.",
            409,
          );
        }
        if (replayed.outcome) {
          throw new CustomGameHostingError(
            "This game already has a canonical outcome; recover completion instead of refunding.",
            409,
          );
        }
      }
    } else {
      const persisted = await getPersistedGameEvents(tx, locked.id);
      if (persisted.status === "invalid") {
        throw new CustomGameHostingError(
          "Canonical Influence history is invalid; inspect/repair history before releasing credits.",
          409,
        );
      }
      const projection = getPersistedGameProjection(persisted);
      if (projection.status === "failed") {
        throw new CustomGameHostingError(
          "Canonical Influence projection failed; inspect/repair history before releasing credits.",
          409,
        );
      }
      if (projection.summary?.retrospective.outcome) {
        throw new CustomGameHostingError(
          "This game already has a canonical outcome; recover completion instead of refunding.",
          409,
        );
      }
    }

    const endedAt = new Date().toISOString();
    await tx
      .update(schema.gameRunOwners)
      .set({
        status: "revoked",
        revokedAt: endedAt,
        kernelHealth: "suspended",
        failureReason: reason,
      })
      .where(
        and(
          eq(schema.gameRunOwners.gameId, locked.id),
          eq(schema.gameRunOwners.status, "active"),
        ),
      );
    await tx
      .update(schema.games)
      .set({ status: "cancelled", endedAt })
      .where(eq(schema.games.id, locked.id));

    const refunded = await refundFrontierSeatsOnGameCancelled(tx, {
      gameId: locked.id,
      reason,
    });
    await purgeGameMemoryIndex(tx, locked.id);

    return {
      gameId: locked.id,
      slug: locked.slug,
      status: "cancelled" as const,
      ...refunded,
    };
  });

  await tryRefreshGameWatchStateSummary(db, game.id, "game_cancelled");
  await refreshPublicProjectionsBestEffort(db, {
    kind: "game_changed",
    gameId: game.id,
    gameSlug: game.slug,
  });

  return result;
}
