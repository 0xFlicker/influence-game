import { and, desc, eq, inArray, or } from "drizzle-orm";
import { gameHref } from "@influence/engine/game-links";
import { isOrdinaryGameKind, type HouseGameKind } from "@influence/engine/game-availability";
import { schema, type DrizzleDB } from "../db/index.js";
import { isViewerGame, ordinaryGameFilter, publicGameFilter } from "./game-visibility.js";
import { resolveSubjectGameAccessClaims } from "./match-access-context.js";

export type HouseReadDB = Pick<DrizzleDB, "select">;
export type HouseGame = typeof schema.games.$inferSelect;
export type HouseCollection = "public" | "mine" | "producer";
export class HouseInspectionError extends Error {
  constructor(
    public readonly code:
      | "not_accessible"
      | "invalid_input"
      | "invalid_cursor"
      | "unsupported_game_kind"
      | "not_started"
      | "not_completed"
      | "unavailable"
      | "entry_too_large"
      | "conflict"
      | "admission_closed",
    message: string,
  ) {
    super(message);
  }
}
export async function resolveHouseSpectatorGame(
  db: HouseReadDB,
  idOrSlug: string,
): Promise<HouseGame & { gameKind: HouseGameKind }> {
  const [game] = await db
    .select()
    .from(schema.games)
    .where(and(ordinaryGameFilter(), or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug))))
    .limit(1);
  if (!game || !isOrdinaryGameKind(game.gameKind) || !isViewerGame(game))
    throw new HouseInspectionError("not_accessible", "Game is unavailable");
  return { ...game, gameKind: game.gameKind };
}
export function normalizeGameTitle(title?: string | null): string | undefined {
  if (typeof title !== "string") return undefined;
  const trimmed = title.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
export async function readHouseGameTitles(
  db: HouseReadDB,
  gameIds: readonly string[],
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(gameIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return new Map();
  const rows = await db
    .select({
      gameId: schema.gameEpisodePresentations.gameId,
      title: schema.gameEpisodePresentations.title,
    })
    .from(schema.gameEpisodePresentations)
    .where(inArray(schema.gameEpisodePresentations.gameId, uniqueIds));
  const titles = new Map<string, string>();
  for (const row of rows) {
    const normalized = normalizeGameTitle(row.title);
    if (normalized) titles.set(row.gameId, normalized);
  }
  return titles;
}
export function houseGameIdentity(
  game: Pick<HouseGame, "id" | "slug" | "gameKind" | "status" | "createdAt">,
  title?: string | null,
) {
  if (!isOrdinaryGameKind(game.gameKind))
    throw new HouseInspectionError("not_accessible", "Game is unavailable");
  const normalizedTitle = normalizeGameTitle(title);
  return {
    id: game.id,
    slug: game.slug,
    ...(normalizedTitle ? { title: normalizedTitle } : {}),
    gameKind: game.gameKind,
    status: game.status,
    createdAt: game.createdAt,
    href: gameHref(game.slug),
  };
}
/** Both admission seats and the frozen started roster establish Werewolf ownership. */
export async function houseOwnedGameIds(
  db: HouseReadDB,
  userId: string,
  includeCreated = true,
): Promise<Set<string>> {
  const claims = await resolveSubjectGameAccessClaims(db, userId);
  const gameIds = includeCreated ? claims.gameIds : claims.joinedGameIds;
  const profiles = await db
    .select({ id: schema.agentProfiles.id })
    .from(schema.agentProfiles)
    .where(eq(schema.agentProfiles.userId, userId));
  const owned = new Set(profiles.map((p) => p.id));
  const seats = await db.select().from(schema.werewolfLobbySeats);
  for (const seat of seats)
    if (seat.agentProfileId && owned.has(seat.agentProfileId)) gameIds.add(seat.gameId);
  const starts = await db
    .select()
    .from(schema.werewolfEvents)
    .where(eq(schema.werewolfEvents.sequence, 1));
  for (const row of starts)
    if (
      row.event?.type === "werewolf.started" &&
      Array.isArray(row.event.payload?.players) &&
      row.event.payload.players.some(
        (p) =>
          p &&
          typeof p.agentProfileId === "string" &&
          owned.has(p.agentProfileId),
      )
    )
      gameIds.add(row.gameId);
  return gameIds;
}
/** Filter eligibility before a shared, deterministic limit. No event reads for public discovery. */
export async function listHouseGames(
  db: HouseReadDB,
  input: {
    collection?: HouseCollection;
    gameKind?: HouseGameKind;
    limit?: number;
  },
  access: { userId: string; producer: boolean },
) {
  const collection = input.collection ?? "public";
  if (
    !Number.isSafeInteger(input.limit ?? 20) ||
    (input.limit ?? 20) < 1 ||
    (input.limit ?? 20) > 100
  )
    throw new HouseInspectionError(
      "invalid_input",
      "Limit must be between 1 and 100",
    );
  if (collection === "producer" && !access.producer)
    throw new HouseInspectionError(
      "not_accessible",
      "Producer collection requires producer access",
    );
  const owned =
    collection === "mine" ? await houseOwnedGameIds(db, access.userId) : null;
  const query = db
    .select()
    .from(schema.games)
    .where(
      and(
        collection === "public" ? publicGameFilter() : ordinaryGameFilter(),
        owned ? inArray(schema.games.id, [...owned]) : undefined,
        input.gameKind ? eq(schema.games.gameKind, input.gameKind) : undefined,
      ),
    )
    .orderBy(desc(schema.games.createdAt), desc(schema.games.id));
  // Owner visibility includes Unlisted and still excludes hidden or malformed rows.
  const limit = input.limit ?? 20;
  const selected = collection === "mine"
    ? (await query).filter(isViewerGame).slice(0, limit)
    : await query.limit(limit);
  const titles = await readHouseGameTitles(
    db,
    selected.map((game) => game.id),
  );
  const games = selected.map((game) =>
    houseGameIdentity(game, titles.get(game.id)),
  );
  return { schemaVersion: 2 as const, collection, games };
}
