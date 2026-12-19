import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  actorProviderManifest,
  contestantManifest,
  gameModelPolicy,
  HOUSE_CAST,
  HOUSE_PERSONA_KEYS,
  summarizeModelRouting,
  validateCanonicalGameEvent,
  type CanonicalGameEvent,
  type GameModelRouting,
  type ModelPreference,
} from "@influence/engine";
import type { WerewolfPlayer } from "@influence/engine/werewolf";
import { schema, type DrizzleDB } from "../db/index.js";
import type { GameStatus } from "../db/schema.js";
import { hashCanonicalEvent } from "./game-events.js";

/** Canonical account handle for official House showcase profiles (@thehouse). */
export const OFFICIAL_HOUSE_OWNER_HANDLE = "thehouse" as const;

/** Seats with fallbackRate strictly below 5% are considered fallback-pure. */
export const FALLBACK_PURITY_THRESHOLD = 0.05;

export type EvalAgentTier = "house_filler" | "house_official" | "user_custom";

export type EvalBackstorySource =
  | "house_cast_backstory"
  | "house_empty_spare"
  | "custom_owner_persona"
  | "werewolf_house_blurb"
  | "unknown";

export interface EvalSeatFallbackStats {
  requestedModelId: string | null;
  actualPrimaryModel: string | null;
  totalCalls: number;
  fallbackCalls: number;
  fallbackRate: number | null;
  fallbackPure: boolean | null;
}

export interface EvalSeatIdentity extends EvalSeatFallbackStats {
  id: string;
  name: string;
  /** 0-based canonical seat index (canonical opening roster order for started games, joinedAt+id order for waiting lobbies). */
  seatOrder: number;
  agentTier: EvalAgentTier;
  isBareArchetype: boolean;
  agentProfileId: string | null;
  ownerHandle: string | null;
  personaKey: string | null;
  backstorySource: EvalBackstorySource;
}

export interface EvalRoutingSeat extends EvalSeatIdentity {
  preference: ModelPreference;
  source: "override" | "game_default" | "enrollment";
  manifest: ReturnType<typeof contestantManifest>;
}

export type ModelRoutingReportEntry = ReturnType<typeof summarizeModelRouting>[number];

export interface LoadedGameEvalSeats {
  policy: GameModelRouting;
  report: ModelRoutingReportEntry[];
  seats: EvalRoutingSeat[];
}

export interface EvalSeatGameInput {
  id: string;
  gameKind: "influence" | "werewolf";
  config: string;
  status?: GameStatus;
  policyOverride?: GameModelRouting;
}

export interface InfluenceRosterPlayer {
  id: string;
  name: string;
}

export function extractInfluenceRosterPlayers(
  events: readonly CanonicalGameEvent[],
): readonly InfluenceRosterPlayer[] | null {
  const roster = events.find((event) => event.type === "game.roster_initialized");
  if (!roster || roster.type !== "game.roster_initialized") return null;
  return roster.payload.players.map((player) => ({
    id: player.id,
    name: player.name,
  }));
}

const HOUSE_CAST_NAMES = new Set<string>(HOUSE_CAST.map((member) => member.name));
const KNOWN_ARCHETYPE_KEYS = new Set<string>(HOUSE_PERSONA_KEYS);

type SelectDb = Pick<DrizzleDB, "select">;

function normalizeOptionalString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeHandle(value: string | null | undefined): string | null {
  const normalized = normalizeOptionalString(value);
  return normalized ? normalized.toLowerCase() : null;
}

export function classifyAgentTier(
  agentProfileId: string | null | undefined,
  ownerHandle: string | null | undefined,
): { agentTier: EvalAgentTier; isBareArchetype: boolean } {
  if (!agentProfileId) {
    return { agentTier: "house_filler", isBareArchetype: true };
  }
  if (normalizeHandle(ownerHandle) === OFFICIAL_HOUSE_OWNER_HANDLE) {
    return { agentTier: "house_official", isBareArchetype: false };
  }
  return { agentTier: "user_custom", isBareArchetype: false };
}

export function resolveBackstorySource(input: {
  gameKind: "influence" | "werewolf";
  agentProfileId: string | null | undefined;
  seatName: string | null | undefined;
}): EvalBackstorySource {
  if (input.agentProfileId) {
    return "custom_owner_persona";
  }
  if (input.gameKind === "werewolf") {
    return "werewolf_house_blurb";
  }
  const trimmedName = normalizeOptionalString(input.seatName);
  if (!trimmedName) {
    return "unknown";
  }
  return HOUSE_CAST_NAMES.has(trimmedName)
    ? "house_cast_backstory"
    : "house_empty_spare";
}

export function resolveSeatPersonaKey(input: {
  personaKey?: unknown;
  profilePersonaKey?: unknown;
  personaPersonality?: unknown;
}): string | null {
  const direct = normalizeOptionalString(input.personaKey);
  if (direct) return direct.toLowerCase();
  const profile = normalizeOptionalString(input.profilePersonaKey);
  if (profile) return profile.toLowerCase();
  const personality = normalizeOptionalString(input.personaPersonality)?.toLowerCase();
  if (personality && KNOWN_ARCHETYPE_KEYS.has(personality)) {
    return personality;
  }
  return null;
}

export function resolveActualPrimaryModel(
  actualRoutes: Readonly<Record<string, number>> | null | undefined,
  requestedModelId: string | null,
): string | null {
  if (!actualRoutes) return null;
  let bestCatalogId: string | null = null;
  let bestCount = 0;
  for (const [catalogId, count] of Object.entries(actualRoutes)) {
    if (!Number.isFinite(count) || count <= 0) continue;
    if (
      count > bestCount
      || (
        count === bestCount
        && bestCatalogId !== null
        && (
          (catalogId === requestedModelId && bestCatalogId !== requestedModelId)
          || (
            catalogId !== requestedModelId
            && bestCatalogId !== requestedModelId
            && catalogId < bestCatalogId
          )
        )
      )
    ) {
      bestCatalogId = catalogId;
      bestCount = count;
    }
  }
  return bestCatalogId;
}

export function computeSeatFallbackStats(input: {
  requestedModelId: string | null;
  reportEntry?: Pick<ModelRoutingReportEntry, "accepted" | "preferred" | "actualRoutes"> | null;
}): EvalSeatFallbackStats {
  const totalCalls = input.reportEntry?.accepted ?? 0;
  const fallbackCalls = input.reportEntry
    ? Math.max(0, input.reportEntry.accepted - input.reportEntry.preferred)
    : 0;
  const fallbackRate = totalCalls > 0 ? fallbackCalls / totalCalls : null;
  const fallbackPure = fallbackRate !== null ? fallbackRate < FALLBACK_PURITY_THRESHOLD : null;
  const actualPrimaryModel = totalCalls > 0
    ? resolveActualPrimaryModel(input.reportEntry?.actualRoutes, input.requestedModelId)
    : null;
  return {
    requestedModelId: input.requestedModelId,
    actualPrimaryModel,
    totalCalls,
    fallbackCalls,
    fallbackRate,
    fallbackPure,
  };
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to empty object for malformed historical JSON.
  }
  return {};
}

interface RawSeatRecord {
  id: string;
  seatOrder: number;
  agentProfileId: string | null;
  modelPreference: ModelPreference;
  frozenName: string | null;
  fallbackName: string | null;
  preferFrozenName: boolean;
  personaKey: string | null;
  personaPersonality: string | null;
}

export interface LoadGameEvalSeatsOptions {
  /** Optional preloaded werewolf.started player rosters keyed by gameId. */
  werewolfStartedPlayersByGameId?: ReadonlyMap<string, readonly WerewolfPlayer[]>;
  /** Optional preloaded Influence game.roster_initialized player rosters keyed by gameId. */
  influenceRosterPlayersByGameId?: ReadonlyMap<string, readonly InfluenceRosterPlayer[]>;
  /** Include spend-entry costs when building routing report entries (default true). */
  includeSpendInReport?: boolean;
}

/**
 * Batch-load canonical seats, 3-tier identity, and model fallback-purity stats
 * for one or more Influence and/or Werewolf games.
 *
 * Werewolf seat resolution reconciles both:
 * 1. Canonical frozen `werewolf.started` rosters (recovering historical House fills
 *    omitted from `werewolf_lobby_seats`, e.g. `quick-amber-horn`), and
 * 2. `werewolf_lobby_seats` rows (including `house_character IS NOT NULL` rows for
 *    waiting lobbies and enrollment model preferences).
 */
export async function loadGameEvalSeatsMap(
  db: SelectDb,
  games: readonly EvalSeatGameInput[],
  options: LoadGameEvalSeatsOptions = {},
): Promise<Map<string, LoadedGameEvalSeats>> {
  const result = new Map<string, LoadedGameEvalSeats>();
  if (games.length === 0) return result;

  const gameIds = games.map((game) => game.id);
  const influenceIds = games.filter((game) => game.gameKind === "influence").map((game) => game.id);
  const werewolfIds = games.filter((game) => game.gameKind === "werewolf").map((game) => game.id);
  const missingStartedWerewolfIds = werewolfIds.filter(
    (id) => !options.werewolfStartedPlayersByGameId?.has(id),
  );
  const missingInfluenceRosterIds = influenceIds.filter(
    (id) => !options.influenceRosterPlayersByGameId?.has(id),
  );

  const includeSpend = options.includeSpendInReport !== false;

  const [
    influencePlayerRows,
    influenceRosterRows,
    werewolfLobbyRows,
    werewolfStartRows,
    attemptRows,
  ] = await Promise.all([
    influenceIds.length > 0
      ? db
        .select({
          id: schema.gamePlayers.id,
          gameId: schema.gamePlayers.gameId,
          agentProfileId: schema.gamePlayers.agentProfileId,
          persona: schema.gamePlayers.persona,
          modelPreference: schema.gamePlayers.modelPreference,
          joinedAt: schema.gamePlayers.joinedAt,
        })
        .from(schema.gamePlayers)
        .where(inArray(schema.gamePlayers.gameId, influenceIds))
        .orderBy(asc(schema.gamePlayers.joinedAt), asc(schema.gamePlayers.id))
      : Promise.resolve([]),
    missingInfluenceRosterIds.length > 0
      ? db
        .select({
          gameId: schema.gameEvents.gameId,
          sequence: schema.gameEvents.sequence,
          eventHash: schema.gameEvents.eventHash,
          envelope: schema.gameEvents.envelope,
        })
        .from(schema.gameEvents)
        .where(
          and(
            inArray(schema.gameEvents.gameId, missingInfluenceRosterIds),
            eq(schema.gameEvents.eventType, "game.roster_initialized"),
          ),
        )
        .orderBy(asc(schema.gameEvents.sequence), asc(schema.gameEvents.id))
      : Promise.resolve([]),
    werewolfIds.length > 0
      ? db
        .select({
          id: schema.werewolfLobbySeats.id,
          gameId: schema.werewolfLobbySeats.gameId,
          agentProfileId: schema.werewolfLobbySeats.agentProfileId,
          modelPreference: schema.werewolfLobbySeats.modelPreference,
          houseCharacter: schema.werewolfLobbySeats.houseCharacter,
          joinedAt: schema.werewolfLobbySeats.joinedAt,
        })
        .from(schema.werewolfLobbySeats)
        .where(inArray(schema.werewolfLobbySeats.gameId, werewolfIds))
        .orderBy(asc(schema.werewolfLobbySeats.joinedAt), asc(schema.werewolfLobbySeats.id))
      : Promise.resolve([]),
    missingStartedWerewolfIds.length > 0
      ? db
        .select({
          gameId: schema.werewolfEvents.gameId,
          event: schema.werewolfEvents.event,
        })
        .from(schema.werewolfEvents)
        .where(
          and(
            inArray(schema.werewolfEvents.gameId, missingStartedWerewolfIds),
            eq(schema.werewolfEvents.sequence, 1),
          ),
        )
      : Promise.resolve([]),
    includeSpend
      ? db
        .select({
          gameId: schema.providerCallAttempts.gameId,
          preferredCatalogId: schema.providerLogicalCalls.preferredCatalogId,
          actorId: schema.providerLogicalCalls.actorId,
          actorRole: schema.providerLogicalCalls.actorRole,
          semantic: schema.providerLogicalCalls.semanticCoordinate,
          id: schema.providerCallAttempts.id,
          accepted: schema.providerLogicalCalls.acceptedAttemptId,
          catalogId: schema.providerCallAttempts.catalogId,
          failure: schema.providerCallAttempts.outcomeKind,
          estimated: schema.gameProviderSpendEntries.estimatedCostMicrousd,
          actual: schema.gameProviderSpendEntries.actualCostMicrousd,
        })
        .from(schema.providerCallAttempts)
        .innerJoin(
          schema.providerLogicalCalls,
          eq(schema.providerLogicalCalls.id, schema.providerCallAttempts.logicalCallId),
        )
        .leftJoin(
          schema.gameProviderSpendEntries,
          eq(
            schema.gameProviderSpendEntries.sourceKey,
            sql`'provider-attempt:' || ${schema.providerCallAttempts.id}`,
          ),
        )
        .where(inArray(schema.providerCallAttempts.gameId, gameIds))
      : db
        .select({
          gameId: schema.providerCallAttempts.gameId,
          preferredCatalogId: schema.providerLogicalCalls.preferredCatalogId,
          actorId: schema.providerLogicalCalls.actorId,
          actorRole: schema.providerLogicalCalls.actorRole,
          semantic: schema.providerLogicalCalls.semanticCoordinate,
          id: schema.providerCallAttempts.id,
          accepted: schema.providerLogicalCalls.acceptedAttemptId,
          catalogId: schema.providerCallAttempts.catalogId,
          failure: schema.providerCallAttempts.outcomeKind,
          estimated: sql<number | null>`NULL`,
          actual: sql<number | null>`NULL`,
        })
        .from(schema.providerCallAttempts)
        .innerJoin(
          schema.providerLogicalCalls,
          eq(schema.providerLogicalCalls.id, schema.providerCallAttempts.logicalCallId),
        )
        .where(inArray(schema.providerCallAttempts.gameId, gameIds)),
  ]);

  const influenceRowsByGame = new Map<string, typeof influencePlayerRows>();
  for (const row of influencePlayerRows) {
    const list = influenceRowsByGame.get(row.gameId) ?? [];
    list.push(row);
    influenceRowsByGame.set(row.gameId, list);
  }

  const werewolfLobbyByGame = new Map<string, typeof werewolfLobbyRows>();
  for (const row of werewolfLobbyRows) {
    const list = werewolfLobbyByGame.get(row.gameId) ?? [];
    list.push(row);
    werewolfLobbyByGame.set(row.gameId, list);
  }

  const influenceRosterByGame = new Map<string, readonly InfluenceRosterPlayer[]>();
  if (options.influenceRosterPlayersByGameId) {
    for (const [gameId, players] of options.influenceRosterPlayersByGameId) {
      influenceRosterByGame.set(gameId, players);
    }
  }
  for (const row of influenceRosterRows) {
    if (influenceRosterByGame.has(row.gameId)) continue;
    const validated = validateCanonicalGameEvent(row.envelope);
    if (!validated.ok) continue;
    const event = row.envelope as unknown as CanonicalGameEvent;
    if (
      event.type === "game.roster_initialized"
      && event.gameId === row.gameId
      && event.sequence === row.sequence
      && row.eventHash === hashCanonicalEvent(event)
    ) {
      influenceRosterByGame.set(
        row.gameId,
        event.payload.players.map((player) => ({
          id: player.id,
          name: player.name,
        })),
      );
    }
  }

  const werewolfStartedByGame = new Map<string, readonly WerewolfPlayer[]>();
  if (options.werewolfStartedPlayersByGameId) {
    for (const [gameId, players] of options.werewolfStartedPlayersByGameId) {
      werewolfStartedByGame.set(gameId, players);
    }
  }
  for (const row of werewolfStartRows) {
    if (row.event.type === "werewolf.started") {
      werewolfStartedByGame.set(row.gameId, row.event.payload.players);
    }
  }

  const attemptsByGame = new Map<string, typeof attemptRows>();
  for (const row of attemptRows) {
    const list = attemptsByGame.get(row.gameId) ?? [];
    list.push(row);
    attemptsByGame.set(row.gameId, list);
  }

  const rawSeatsByGame = new Map<string, RawSeatRecord[]>();
  const profileIdSet = new Set<string>();

  for (const game of games) {
    const rawSeats: RawSeatRecord[] = [];
    const isStartedByStatus = game.status !== undefined && game.status !== "waiting";
    if (game.gameKind === "werewolf") {
      const lobbySeats = werewolfLobbyByGame.get(game.id) ?? [];
      const lobbyById = new Map(lobbySeats.map((seat) => [seat.id, seat]));
      const startedPlayers = werewolfStartedByGame.get(game.id);
      if (startedPlayers && startedPlayers.length > 0) {
        startedPlayers.forEach((player, seatOrder) => {
          const lobbySeat = lobbyById.get(player.id);
          const agentProfileId = player.agentProfileId ?? lobbySeat?.agentProfileId ?? null;
          if (agentProfileId) profileIdSet.add(agentProfileId);
          const frozenName = normalizeOptionalString(player.name)
            ?? normalizeOptionalString(lobbySeat?.houseCharacter?.name);
          rawSeats.push({
            id: player.id,
            seatOrder,
            agentProfileId,
            modelPreference: lobbySeat?.modelPreference ?? "default",
            frozenName,
            fallbackName: frozenName,
            preferFrozenName: true,
            personaKey: normalizeOptionalString(player.personaKey)
              ?? normalizeOptionalString(lobbySeat?.houseCharacter?.personaKey),
            personaPersonality: null,
          });
        });
      } else {
        lobbySeats.forEach((seat, seatOrder) => {
          if (seat.agentProfileId) profileIdSet.add(seat.agentProfileId);
          const houseName = normalizeOptionalString(seat.houseCharacter?.name);
          rawSeats.push({
            id: seat.id,
            seatOrder,
            agentProfileId: seat.agentProfileId,
            modelPreference: seat.modelPreference,
            frozenName: isStartedByStatus ? houseName : null,
            fallbackName: houseName,
            preferFrozenName: isStartedByStatus,
            personaKey: normalizeOptionalString(seat.houseCharacter?.personaKey),
            personaPersonality: null,
          });
        });
      }
    } else {
      const players = influenceRowsByGame.get(game.id) ?? [];
      const playersById = new Map(players.map((player) => [player.id, player]));
      const rosterPlayers = influenceRosterByGame.get(game.id);
      if (rosterPlayers && rosterPlayers.length > 0) {
        const seenIds = new Set<string>();
        rosterPlayers.forEach((rosterPlayer, seatOrder) => {
          seenIds.add(rosterPlayer.id);
          const dbPlayer = playersById.get(rosterPlayer.id);
          if (dbPlayer?.agentProfileId) profileIdSet.add(dbPlayer.agentProfileId);
          const persona = dbPlayer ? parseJsonObject(dbPlayer.persona) : {};
          const personaName = normalizeOptionalString(persona.name);
          rawSeats.push({
            id: rosterPlayer.id,
            seatOrder,
            agentProfileId: dbPlayer?.agentProfileId ?? null,
            modelPreference: dbPlayer?.modelPreference ?? "default",
            frozenName: normalizeOptionalString(rosterPlayer.name) ?? personaName,
            fallbackName: personaName,
            preferFrozenName: true,
            personaKey: normalizeOptionalString(persona.personaKey),
            personaPersonality: normalizeOptionalString(persona.personality),
          });
        });
        for (const player of players) {
          if (seenIds.has(player.id)) continue;
          if (player.agentProfileId) profileIdSet.add(player.agentProfileId);
          const persona = parseJsonObject(player.persona);
          const personaName = normalizeOptionalString(persona.name);
          rawSeats.push({
            id: player.id,
            seatOrder: rawSeats.length,
            agentProfileId: player.agentProfileId,
            modelPreference: player.modelPreference,
            frozenName: personaName,
            fallbackName: personaName,
            preferFrozenName: true,
            personaKey: normalizeOptionalString(persona.personaKey),
            personaPersonality: normalizeOptionalString(persona.personality),
          });
        }
      } else {
        players.forEach((player, seatOrder) => {
          if (player.agentProfileId) profileIdSet.add(player.agentProfileId);
          const persona = parseJsonObject(player.persona);
          const personaName = normalizeOptionalString(persona.name);
          rawSeats.push({
            id: player.id,
            seatOrder,
            agentProfileId: player.agentProfileId,
            modelPreference: player.modelPreference,
            frozenName: isStartedByStatus ? personaName : null,
            fallbackName: personaName,
            preferFrozenName: isStartedByStatus,
            personaKey: normalizeOptionalString(persona.personaKey),
            personaPersonality: normalizeOptionalString(persona.personality),
          });
        });
      }
    }
    rawSeatsByGame.set(game.id, rawSeats);
  }

  const profileIds = [...profileIdSet];
  const profileRows = profileIds.length > 0
    ? await db
      .select({
        id: schema.agentProfiles.id,
        name: schema.agentProfiles.name,
        personaKey: schema.agentProfiles.personaKey,
        ownerHandle: schema.users.handle,
      })
      .from(schema.agentProfiles)
      .leftJoin(schema.users, eq(schema.users.id, schema.agentProfiles.userId))
      .where(inArray(schema.agentProfiles.id, profileIds))
    : [];
  const profileById = new Map(profileRows.map((profile) => [profile.id, profile]));

  for (const game of games) {
    const config = parseJsonObject(game.config);
    const policy = game.policyOverride ?? gameModelPolicy(config);
    const gameAttempts = attemptsByGame.get(game.id) ?? [];
    const report = summarizeModelRouting(
      gameAttempts.map((attempt) => ({
        actorId: ["house", "system", "producer"].includes(attempt.actorRole)
          ? "house"
          : attempt.actorId ?? "unknown",
        preferredCatalogId: attempt.preferredCatalogId
          ?? actorProviderManifest(config, { id: attempt.actorId, role: attempt.actorRole })[0]!.catalogId,
        decision: (attempt.semantic as { kind?: string } | null)?.kind !== "context_compaction",
        actualCatalogId: attempt.catalogId ?? "unknown",
        accepted: attempt.accepted === attempt.id,
        failure: attempt.failure ?? "unresolved",
        estimatedCostMicrousd: attempt.estimated,
        actualCostMicrousd: attempt.actual,
      })),
    );
    const reportByActorId = new Map(report.map((entry) => [entry.actorId, entry]));
    const needsImages = game.gameKind !== "werewolf" && config.visualMode === true;
    const rawSeats = rawSeatsByGame.get(game.id) ?? [];

    const seats: EvalRoutingSeat[] = rawSeats.map((rawSeat) => {
      const profile = rawSeat.agentProfileId
        ? profileById.get(rawSeat.agentProfileId)
        : undefined;
      const ownerHandle = rawSeat.agentProfileId
        ? normalizeHandle(profile?.ownerHandle)
        : null;
      const { agentTier, isBareArchetype } = classifyAgentTier(
        rawSeat.agentProfileId,
        ownerHandle,
      );
      const profileName = normalizeOptionalString(profile?.name);
      const resolvedName = rawSeat.preferFrozenName
        ? (rawSeat.frozenName ?? profileName ?? rawSeat.fallbackName)
        : (profileName ?? rawSeat.fallbackName);
      const seatName = resolvedName ?? rawSeat.id;
      const backstorySource = resolveBackstorySource({
        gameKind: game.gameKind,
        agentProfileId: rawSeat.agentProfileId,
        seatName: resolvedName,
      });
      const personaKey = resolveSeatPersonaKey({
        personaKey: rawSeat.personaKey,
        profilePersonaKey: profile?.personaKey,
        personaPersonality: rawSeat.personaPersonality,
      });
      const manifest = policy.contestants?.[rawSeat.id]
        ?? contestantManifest(
          policy,
          policy.overrides[rawSeat.id] ?? rawSeat.modelPreference,
          needsImages,
        );
      const requestedModelId = manifest[0]?.catalogId ?? null;
      const fallbackStats = computeSeatFallbackStats({
        requestedModelId,
        reportEntry: reportByActorId.get(rawSeat.id) ?? null,
      });
      const source: EvalRoutingSeat["source"] = Object.hasOwn(policy.overrides, rawSeat.id)
        ? "override"
        : rawSeat.modelPreference === "default"
          ? "game_default"
          : "enrollment";

      return {
        id: rawSeat.id,
        name: seatName,
        seatOrder: rawSeat.seatOrder,
        agentTier,
        isBareArchetype,
        agentProfileId: rawSeat.agentProfileId,
        ownerHandle,
        personaKey,
        backstorySource,
        preference: rawSeat.modelPreference,
        source,
        manifest,
        ...fallbackStats,
      };
    });

    result.set(game.id, { policy, report, seats });
  }

  return result;
}
