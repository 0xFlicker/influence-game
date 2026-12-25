import { ordinaryGameFilter } from "./game-visibility.js";
import { freezeChampionshipInfluenceRoster } from "./championship-game-roster.js";
import { authorizedModelPreference } from "./game-model-routing.js";
import {
  reserveFrontierSeatOnJoinInTransaction,
  resolveSeatAuthorizedFrontierCredits,
} from "./frontier-seat-billing.js";
import { Hydrated } from "./payload-storage.js";
import { randomUUID } from "node:crypto";
import {
  resolveProviderManifestFromGameConfig, resolveProviderManifest, contestantManifest, gameModelPolicy,
} from "@influence/engine";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { userHasAnyRole } from "../db/rbac.js";
import { hasEligibleAgentContent, hasFullBodyAgentArt, hasUncroppedFullBodyAvatar } from "./agent-content-eligibility.js";
import {
  resolveFreeTrackEffectiveRuntimeSnapshot,
  resolveGameEffectiveAgentRevisionInTransaction,
} from "./agent-revisions.js";
import { readAgentTransparentArtwork } from "./agent-transparent-bodies.js";

type DrizzleTransaction = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];
type GameRow = typeof schema.games.$inferSelect;
type PlayerRow = typeof schema.gamePlayers.$inferSelect;
type ProfileRow = typeof schema.agentProfiles.$inferSelect;

export type OwnedSeatProjectionErrorCode = "invalid_state" | "rated_roster_invalid";
export type OwnedSeatProjectionErrorReason =
  | "model_incompatible"
  | "game_not_found"
  | "game_not_waiting"
  | "season_not_active"
  | "capacity"
  | "duplicate_owner"
  | "owner_seat_limit"
  | "profile_not_owned"
  | "profile_unavailable"
  | "full_body_required"
  | "portrait_crop_required"
  | "name_conflict"
  | "invalid_game_config"
  | "invalid_seat_config";

export class OwnedSeatProjectionError extends Error {
  constructor(
    message: string,
    public readonly code: OwnedSeatProjectionErrorCode,
    public readonly reason: OwnedSeatProjectionErrorReason,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "OwnedSeatProjectionError";
  }
}

export interface OwnedSeatOverrides {
  temperature?: number;
}

export interface OwnedSeatProjection {
  profile: ProfileRow;
  revision: Hydrated<typeof schema.agentRevisions.$inferSelect>;
  persona: string;
  agentConfig: string;
}

export interface OwnedSeatReconciliation {
  seat: PlayerRow;
  projection: OwnedSeatProjection;
  disposition: "reconciled" | "already_current";
}

/**
 * Locks a known game set in stable order without assuming the rows are still
 * waiting. Callers use the returned state to distinguish reconciliation from
 * a roster that crossed the freeze boundary while the lock was contended.
 */
export async function lockRosterGamesInTransaction(
  tx: DrizzleTransaction,
  gameIds: readonly string[],
): Promise<GameRow[]> {
  const sortedIds = [...new Set(gameIds)].sort();
  if (sortedIds.length === 0) return [];
  await tx.execute(sql`
    SELECT id
    FROM games
    WHERE id IN (${sql.join(sortedIds.map((id) => sql`${id}`), sql`, `)})
      AND ${ordinaryGameFilter()}
    ORDER BY id
    FOR UPDATE
  `);
  return tx.select().from(schema.games)
    .where(and(ordinaryGameFilter(), inArray(schema.games.id, sortedIds)))
    .orderBy(asc(schema.games.id));
}

/**
 * Locks the game before any profile row and makes the waiting boundary
 * authoritative for a live roster write.
 */
export async function lockWaitingGameForRosterWrite(
  tx: DrizzleTransaction,
  gameId: string,
): Promise<GameRow> {
  await tx.execute(sql`SELECT id FROM games WHERE id = ${gameId} AND ${ordinaryGameFilter()} FOR UPDATE`);
  const game = (await tx.select().from(schema.games)
    .where(and(ordinaryGameFilter(), eq(schema.games.id, gameId))).limit(1))[0];
  if (!game) {
    throw projectionError("Game not found.", "rated_roster_invalid", "game_not_found");
  }
  if (game.status !== "waiting" || game.startedAt) {
    throw projectionError(
      "This game is no longer accepting roster changes.",
      "invalid_state",
      "game_not_waiting",
    );
  }
  return game;
}

/**
 * Builds the only tuple an owned waiting seat may persist. The game must
 * already be locked, so the next contended row is always the profile.
 */
export async function projectOwnedSeatInTransaction(
  tx: DrizzleTransaction,
  input: {
    game: GameRow;
    userId: string;
    agentProfileId: string;
    overrides?: OwnedSeatOverrides;
    useDefaultModel?: boolean;
  },
): Promise<OwnedSeatProjection> {
  const [competition] = await tx.select({ id: schema.championshipMatchAttempts.gameId }).from(schema.championshipMatchAttempts).where(eq(schema.championshipMatchAttempts.gameId, input.game.id));
  if (competition) throw projectionError("Championship seats use their locked competition revision.", "invalid_state", "game_not_waiting");
  await tx.execute(sql`
    SELECT id
    FROM agent_profiles
    WHERE id = ${input.agentProfileId}
    FOR UPDATE
  `);
  const profile = (await tx.select().from(schema.agentProfiles).where(and(
    eq(schema.agentProfiles.id, input.agentProfileId),
    eq(schema.agentProfiles.userId, input.userId),
  )).limit(1))[0];
  if (!profile) {
    throw projectionError(
      "The seat agent is not owned by this player account.",
      "rated_roster_invalid",
      "profile_not_owned",
    );
  }
  if (!hasEligibleAgentContent(profile)) {
    throw projectionError("This character is unavailable for new games pending moderation or restoration.", "rated_roster_invalid", "profile_unavailable");
  }

  const gameConfig = parseGameConfig(input.game.config);
  const temperature = normalizeTemperature(input.overrides?.temperature);
  const [existingSeat] = await tx.select().from(schema.gamePlayers).where(and(eq(schema.gamePlayers.gameId, input.game.id), eq(schema.gamePlayers.agentProfileId, profile.id)));
  if (!existingSeat && (!hasFullBodyAgentArt(profile) || hasUncroppedFullBodyAvatar(profile))) {
    // A Daily Free draw must honor a standing entry accepted before this gate.
    const [queued] = input.game.trackType === "free"
      ? await tx.select({ id: schema.freeGameQueue.id }).from(schema.freeGameQueue).where(and(
        eq(schema.freeGameQueue.userId, input.userId),
        eq(schema.freeGameQueue.agentProfileId, profile.id),
      )).limit(1)
      : [];
    if (!queued) {
      throw !hasFullBodyAgentArt(profile)
        ? projectionError("Add a full-body image to this agent before joining a game.", "rated_roster_invalid", "full_body_required")
        : projectionError("Confirm a headshot portrait crop for this agent before joining a game.", "rated_roster_invalid", "portrait_crop_required");
    }
  }
  const policy = gameConfig.modelRouting ? gameModelPolicy(gameConfig) : null;
  const preference = input.useDefaultModel
    ? ("default" as const)
    : (existingSeat?.modelPreference ?? profile.modelPreference);
  const resolvedModelSelection = (() => {
    try {
      return policy
        ? resolveProviderManifest(contestantManifest(policy, (existingSeat ? policy.overrides[existingSeat.id] : undefined) ?? preference, JSON.parse(input.game.config).visualMode === true))[0]!
        : resolveProviderManifestFromGameConfig(gameConfig)[0]!;
    } catch (error) {
      throw projectionError(error instanceof Error ? error.message : "Character model is incompatible with this game", "rated_roster_invalid", "model_incompatible");
    }
  })();
  const modelSelection = {
    catalogId: resolvedModelSelection.catalogId,
    reasoningPolicy: resolvedModelSelection.reasoningPolicy,
  };
  const effectiveRuntimeSnapshot = resolveFreeTrackEffectiveRuntimeSnapshot(profile, {
    modelSelection,
    temperature,
  });
  const transparentArtwork = (await readAgentTransparentArtwork(tx, [profile])).get(profile.id);
  const persona = JSON.stringify({
    name: effectiveRuntimeSnapshot.name,
    gender: profile.gender,
    personality: effectiveRuntimeSnapshot.personality,
    backstory: effectiveRuntimeSnapshot.backstory,
    strategyHints: effectiveRuntimeSnapshot.strategyInstructions,
    personaKey: effectiveRuntimeSnapshot.personaKey,
    avatarUrl: transparentArtwork?.avatarUrl ?? profile.avatarUrl,
    fullBodyReferenceUrl: profile.fullBodyReferenceUrl,
    contentRevisionId: profile.contentRevisionId,
    headPosition: profile.headPosition,
    portraitCrop: profile.portraitCrop,
    performanceInstructions: profile.performanceInstructions,
  });
  const agentConfig = JSON.stringify({
    ...(!policy && { model: effectiveRuntimeSnapshot.model }),
    temperature: effectiveRuntimeSnapshot.temperature,
  });
  const resolvedRevision = await resolveGameEffectiveAgentRevisionInTransaction(tx, {
    profile,
    effectiveRuntimeSnapshot,
  });

  return {
    profile,
    revision: resolvedRevision.revision,
    persona,
    agentConfig,
  };
}

export async function admitOwnedSeatInTransaction(
  tx: DrizzleTransaction,
  input: {
    gameId: string;
    userId: string;
    agentProfileId: string;
    playerId?: string;
    overrides?: OwnedSeatOverrides;
    acceptedMaxFrontierCredits?: number;
    useDefaultModel?: boolean;
    /** Defaults to true for non-Daily-Free lobbies; Daily Free scheduler passes false. */
    reserveFrontierOnJoin?: boolean;
  },
): Promise<{ game: GameRow; seat: PlayerRow; projection: OwnedSeatProjection; replayed: boolean }> {
  const game = (await lockRosterGamesInTransaction(tx, [input.gameId]))[0];
  if (!game) {
    throw projectionError("Game not found.", "rated_roster_invalid", "game_not_found");
  }
  const players = await tx.select().from(schema.gamePlayers)
    .where(eq(schema.gamePlayers.gameId, game.id))
    .orderBy(asc(schema.gamePlayers.id));
  const existingSeat = players.find((player) => (
    player.userId === input.userId && player.agentProfileId === input.agentProfileId
  ));
  if (existingSeat) {
    const projection = await projectOwnedSeatInTransaction(tx, {
      game,
      userId: input.userId,
      agentProfileId: input.agentProfileId,
      overrides: input.overrides,
    });
    return { game, seat: existingSeat, projection, replayed: true };
  }
  if (game.status !== "waiting" || game.startedAt) {
    throw projectionError(
      "This game is no longer accepting roster changes.",
      "invalid_state",
      "game_not_waiting",
    );
  }
  await assertRatedAdmissionSeason(tx, game);
  if (players.length >= game.maxPlayers) {
    throw projectionError("This game is full.", "rated_roster_invalid", "capacity", {
      gameId: game.id,
      slug: game.slug,
      maxPlayers: game.maxPlayers,
    });
  }
  if (game.seasonId && players.some((player) => player.userId === input.userId)) {
    throw projectionError(
      "Rated games allow only one owned agent per player account.",
      "rated_roster_invalid",
      "duplicate_owner",
    );
  }
  // The game lock serializes different-agent requests for the same owner.
  // Resolve roles from the database so stale sessions cannot retain this right.
  if (players.some((player) => player.userId === input.userId)
    && !await userHasAnyRole(tx, input.userId, ["admin", "sysop", "producer"])) {
    throw projectionError(
      "You already have an agent in this game. Only admins, sysops, and producers can add more than one agent.",
      "invalid_state",
      "owner_seat_limit",
    );
  }

  const projection = await projectOwnedSeatInTransaction(tx, {
    game,
    userId: input.userId,
    agentProfileId: input.agentProfileId,
    overrides: input.overrides,
    useDefaultModel: input.useDefaultModel,
  });
  assertNameAvailable(players, projection.profile.name, {
    gameId: game.id,
    agentId: input.agentProfileId,
  });
  const shouldReserveOnJoin = input.reserveFrontierOnJoin ?? game.trackType !== "free";
  let modelPreference;
  try {
    modelPreference = input.useDefaultModel
      ? ("default" as const)
      : await authorizedModelPreference(tx, input.userId, projection.profile.modelPreference);
  } catch (error) {
    // Scheduled Daily Free draws (where standing queue entries may outlive a Game Master Pass)
    // gracefully downgrade entitlement-gated model preferences to "default" instead of rolling back
    // the entire draw for every queued player (F-006). Interactive joins still fail fast.
    if (!shouldReserveOnJoin && game.trackType === "free") {
      modelPreference = "default" as const;
    } else {
      throw projectionError(
        error instanceof Error ? error.message : "Model access denied",
        "rated_roster_invalid",
        "model_incompatible",
      );
    }
  }
  const seatId = input.playerId ?? randomUUID();
  let authorizedFrontierCredits = input.useDefaultModel || modelPreference === "default"
    ? 0
    : await resolveSeatAuthorizedFrontierCredits(tx, {
        modelPreference,
        profileAuthorizedAnchor: projection.profile.modelPreferenceMaxFrontierAnchor,
        gameKind: game.gameKind === "werewolf" ? "werewolf" : "influence",
        maxPlayers: game.maxPlayers,
        acceptedMaxFrontierCredits: input.acceptedMaxFrontierCredits,
      });

  if (shouldReserveOnJoin) {
    const parsedConfig = (() => {
      try {
        const parsed = JSON.parse(game.config);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      } catch {
        return {};
      }
    })();
    const joinReservation = await reserveFrontierSeatOnJoinInTransaction(tx, {
      gameId: game.id,
      seatId,
      userId: input.userId,
      agentProfileId: projection.profile.id,
      gameKind: game.gameKind === "werewolf" ? "werewolf" : "influence",
      maxPlayers: game.maxPlayers,
      config: parsedConfig,
      modelPreference,
      authorizedFrontierCredits,
      useDefaultModel: input.useDefaultModel,
    });
    modelPreference = joinReservation.modelPreference;
    authorizedFrontierCredits = joinReservation.authorizedFrontierCredits;
  }

  const seat = (await tx.insert(schema.gamePlayers).values({
    id: seatId,
    gameId: game.id,
    userId: input.userId,
    agentProfileId: projection.profile.id,
    agentRevisionId: projection.revision.id,
    persona: projection.persona,
    agentConfig: projection.agentConfig,
    modelPreference,
    authorizedFrontierCredits,
  }).returning())[0];
  if (!seat) throw new Error("Owned seat insert returned no row");
  return { game, seat, projection, replayed: false };
}

/**
 * Reprojects every owned seat in one already-waiting roster. House seats are
 * deliberately untouched. Profiles are locked in stable ID order.
 */
export async function projectWaitingOwnedRosterInTransaction(
  tx: DrizzleTransaction,
  gameId: string,
  options: { allowHouseNameCollisions?: boolean } = {},
): Promise<{ game: GameRow; seats: PlayerRow[] }> {
  const game = await lockWaitingGameForRosterWrite(tx, gameId);
  const frozen = await freezeChampionshipInfluenceRoster(tx, gameId);
  if (frozen) return { game: frozen.game, seats: frozen.seats };
  const players = await tx.select().from(schema.gamePlayers)
    .where(eq(schema.gamePlayers.gameId, game.id))
    .orderBy(asc(schema.gamePlayers.id));
  if (players.length > game.maxPlayers) {
    throw projectionError("This game is over capacity.", "rated_roster_invalid", "capacity");
  }
  if (players.some((player) => player.agentProfileId && !player.userId)) {
    throw projectionError(
      "An owned roster seat is missing its owner.",
      "rated_roster_invalid",
      "profile_not_owned",
    );
  }

  const ownedPlayers = players
    .filter((player): player is PlayerRow & { userId: string; agentProfileId: string } => (
      Boolean(player.userId && player.agentProfileId)
    ))
    .sort((left, right) => left.agentProfileId.localeCompare(right.agentProfileId));
  if (game.seasonId) assertOneOwnedSeatPerUser(ownedPlayers);

  const projections = new Map<string, OwnedSeatProjection>();
  for (const player of ownedPlayers) {
    projections.set(player.id, await projectOwnedSeatInTransaction(tx, {
      game,
      userId: player.userId,
      agentProfileId: player.agentProfileId,
      overrides: parseSeatOverrides(player.agentConfig),
    }));
  }

  const projectedNames = new Map<string, string>();
  for (const player of players) {
    const projection = projections.get(player.id);
    const name = projection?.profile.name ?? personaName(player.persona);
    const normalized = normalizeName(name);
    const existingPlayerId = projectedNames.get(normalized);
    const existingPlayer = existingPlayerId
      ? players.find((candidate) => candidate.id === existingPlayerId)
      : undefined;
    const isHouseOnlyCollision = existingPlayer
      && !existingPlayer.agentProfileId
      && !player.agentProfileId;
    if (existingPlayerId && !(options.allowHouseNameCollisions && isHouseOnlyCollision)) {
      throw projectionError(
        "A player with that name already exists in this game.",
        "rated_roster_invalid",
        "name_conflict",
      );
    }
    if (!existingPlayerId) projectedNames.set(normalized, player.id);
  }

  let changed = false;
  for (const player of ownedPlayers) {
    const projection = projections.get(player.id)!;
    if (
      player.agentRevisionId === projection.revision.id
      && player.persona === projection.persona
      && player.agentConfig === projection.agentConfig
    ) {
      continue;
    }
    changed = true;
    await tx.update(schema.gamePlayers).set({
      agentRevisionId: projection.revision.id,
      persona: projection.persona,
      agentConfig: projection.agentConfig,
    }).where(and(
      eq(schema.gamePlayers.id, player.id),
      eq(schema.gamePlayers.gameId, game.id),
    ));
  }
  const seats = changed
    ? await tx.select().from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, game.id))
      .orderBy(asc(schema.gamePlayers.id))
    : players;
  return { game, seats };
}

/**
 * Reconciles one profile's follower seats inside a game the caller already
 * locked. The helper owns tuple construction and roster-name validation, but
 * deliberately does not open a transaction or widen the lock set.
 */
export async function reconcileOwnedProfileSeatsInLockedGame(
  tx: DrizzleTransaction,
  input: {
    game: GameRow;
    userId: string;
    agentProfileId: string;
  },
): Promise<OwnedSeatReconciliation[]> {
  if (input.game.status !== "waiting" || input.game.startedAt) {
    throw projectionError(
      "This game is no longer accepting roster changes.",
      "invalid_state",
      "game_not_waiting",
    );
  }
  const players = await tx.select().from(schema.gamePlayers)
    .where(eq(schema.gamePlayers.gameId, input.game.id))
    .orderBy(asc(schema.gamePlayers.id));
  const followers = players.filter((player) => player.agentProfileId === input.agentProfileId);
  if (followers.length === 0) return [];
  if (followers.some((player) => player.userId !== input.userId)) {
    throw projectionError(
      "The seat agent is not owned by this player account.",
      "rated_roster_invalid",
      "profile_not_owned",
    );
  }

  const projections: Array<{ player: PlayerRow; projection: OwnedSeatProjection }> = [];
  for (const player of followers) {
    projections.push({
      player,
      projection: await projectOwnedSeatInTransaction(tx, {
        game: input.game,
        userId: input.userId,
        agentProfileId: input.agentProfileId,
        overrides: parseSeatOverrides(player.agentConfig),
      }),
    });
  }

  const projectedNames = new Map<string, string>();
  for (const player of players) {
    const projected = projections.find((entry) => entry.player.id === player.id);
    const name = projected?.projection.profile.name ?? personaName(player.persona);
    const normalized = normalizeName(name);
    if (projectedNames.has(normalized)) {
      throw projectionError(
        "A player with that name already exists in this game.",
        "rated_roster_invalid",
        "name_conflict",
      );
    }
    projectedNames.set(normalized, player.id);
  }

  const reconciled: OwnedSeatReconciliation[] = [];
  for (const { player, projection } of projections) {
    const alreadyCurrent = player.agentRevisionId === projection.revision.id
      && player.persona === projection.persona
      && player.agentConfig === projection.agentConfig;
    if (!alreadyCurrent) {
      await tx.update(schema.gamePlayers).set({
        agentRevisionId: projection.revision.id,
        persona: projection.persona,
        agentConfig: projection.agentConfig,
      }).where(and(
        eq(schema.gamePlayers.id, player.id),
        eq(schema.gamePlayers.gameId, input.game.id),
      ));
    }
    reconciled.push({
      seat: alreadyCurrent ? player : {
        ...player,
        agentRevisionId: projection.revision.id,
        persona: projection.persona,
        agentConfig: projection.agentConfig,
      },
      projection,
      disposition: alreadyCurrent ? "already_current" : "reconciled",
    });
  }
  return reconciled;
}

export async function assertUnownedSeatAdmissionInTransaction(
  tx: DrizzleTransaction,
  input: { gameId: string; name: string },
): Promise<GameRow> {
  const game = await lockWaitingGameForRosterWrite(tx, input.gameId);
  if (game.seasonId) {
    throw projectionError(
      "Rated games require an owned saved agent.",
      "rated_roster_invalid",
      "profile_not_owned",
    );
  }
  const players = await tx.select().from(schema.gamePlayers)
    .where(eq(schema.gamePlayers.gameId, game.id));
  if (players.length >= game.maxPlayers) {
    throw projectionError("This game is full.", "rated_roster_invalid", "capacity");
  }
  assertNameAvailable(players, input.name);
  return game;
}

/**
 * Deletion uses the same game-before-profile order. After the profile lock,
 * any live seat is a hard conflict; historical seats may still be detached.
 */
export async function lockProfileAfterLiveRosterGames(
  tx: DrizzleTransaction,
  input: { profileId: string; userId: string },
): Promise<{ profile: ProfileRow | null; liveGameIds: string[] }> {
  const discovered = await liveGameIdsForProfile(tx, input.profileId);
  if (discovered.length > 0) {
    await tx.execute(sql`
      SELECT id
      FROM games
      WHERE id IN (${sql.join(discovered.map((id) => sql`${id}`), sql`, `)})
      ORDER BY id
      FOR UPDATE
    `);
  }
  await tx.execute(sql`
    SELECT id
    FROM agent_profiles
    WHERE id = ${input.profileId}
    FOR UPDATE
  `);
  const profile = (await tx.select().from(schema.agentProfiles).where(and(
    eq(schema.agentProfiles.id, input.profileId),
    eq(schema.agentProfiles.userId, input.userId),
  )).limit(1))[0] ?? null;
  return {
    profile,
    liveGameIds: profile ? await liveGameIdsForProfile(tx, input.profileId) : [],
  };
}

async function assertRatedAdmissionSeason(tx: DrizzleTransaction, game: GameRow): Promise<void> {
  if (!game.seasonId) return;
  await tx.execute(sql`SELECT id FROM seasons WHERE id = ${game.seasonId} FOR UPDATE`);
  const season = (await tx.select({ status: schema.seasons.status }).from(schema.seasons)
    .where(eq(schema.seasons.id, game.seasonId)).limit(1))[0];
  if (!season || season.status !== "active") {
    throw projectionError(
      "This season is no longer accepting roster changes.",
      "invalid_state",
      "season_not_active",
    );
  }
}

async function liveGameIdsForProfile(
  tx: DrizzleTransaction,
  profileId: string,
): Promise<string[]> {
  const rows = await tx.select({ gameId: schema.games.id })
    .from(schema.gamePlayers)
    .innerJoin(schema.games, eq(schema.gamePlayers.gameId, schema.games.id))
    .where(and(
      ordinaryGameFilter(),
      eq(schema.gamePlayers.agentProfileId, profileId),
      inArray(schema.games.status, ["waiting", "in_progress", "suspended"]),
    ))
    .orderBy(asc(schema.games.id));
  return [...new Set(rows.map((row) => row.gameId))];
}

function assertOneOwnedSeatPerUser(
  players: Array<PlayerRow & { userId: string }>,
): void {
  const owners = new Set<string>();
  for (const player of players) {
    if (owners.has(player.userId)) {
      throw projectionError(
        "Rated games allow only one owned agent per player account.",
        "rated_roster_invalid",
        "duplicate_owner",
      );
    }
    owners.add(player.userId);
  }
}

function assertNameAvailable(
  players: PlayerRow[],
  name: string,
  details?: Record<string, unknown>,
): void {
  const normalized = normalizeName(name);
  if (players.some((player) => normalizeName(personaName(player.persona)) === normalized)) {
    throw projectionError(
      "A player with that name already exists in this game.",
      "rated_roster_invalid",
      "name_conflict",
      details,
    );
  }
}

function personaName(persona: string): string {
  try {
    const parsed = JSON.parse(persona) as { name?: unknown };
    if (typeof parsed.name === "string" && parsed.name.trim()) return parsed.name;
  } catch {
    // Invalid persisted personas fail as a roster conflict instead of being
    // silently replaced during a live write.
  }
  throw projectionError(
    "A roster seat has an invalid persona name.",
    "rated_roster_invalid",
    "name_conflict",
  );
}

function parseGameConfig(value: string): { providerManifest?: unknown; modelSelection?: unknown; modelRouting?: unknown } {
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    return {
      modelRouting: parsed.modelRouting,
      providerManifest: parsed.providerManifest,
      modelSelection: parsed.modelSelection,
    };
  } catch {
    throw projectionError(
      "Game configuration is invalid.",
      "rated_roster_invalid",
      "invalid_game_config",
    );
  }
}

function parseSeatOverrides(value: string): OwnedSeatOverrides {
  try {
    const parsed = JSON.parse(value) as { temperature?: unknown };
    if (parsed.temperature !== undefined
      && (typeof parsed.temperature !== "number" || !Number.isFinite(parsed.temperature))) {
      throw new Error("invalid temperature");
    }
    return {
      ...(typeof parsed.temperature === "number"
        ? { temperature: parsed.temperature }
        : {}),
    };
  } catch {
    throw projectionError(
      "Owned seat configuration is invalid.",
      "rated_roster_invalid",
      "invalid_seat_config",
    );
  }
}

function normalizeTemperature(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0.9;
}

function normalizeName(value: string): string {
  return value.trim().toLowerCase();
}

function projectionError(
  message: string,
  code: OwnedSeatProjectionErrorCode,
  reason: OwnedSeatProjectionErrorReason,
  details?: Record<string, unknown>,
): OwnedSeatProjectionError {
  return new OwnedSeatProjectionError(message, code, reason, details);
}
