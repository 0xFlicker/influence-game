import {and,eq,or,sql} from "drizzle-orm";
import {schema,type DrizzleDB} from "../db/index.js";
/** Viewer reads may advance only through audio that is durably ready. */
export async function audioReadySequence(
  db: Pick<DrizzleDB, "select">,
  gameId: string,
  gameConfig?: string | Record<string, unknown>,
): Promise<number | null> {
  const [row] = await db
    .select({ ready: schema.gameAudioTracks.readyEventSequence })
    .from(schema.gameAudioTracks)
    .where(
      and(
        eq(schema.gameAudioTracks.gameId, gameId),
        eq(schema.gameAudioTracks.active, true),
        eq(schema.gameAudioTracks.coverage, "full"),
        or(eq(schema.gameAudioTracks.mode, "live"), eq(schema.gameAudioTracks.status, "ready")),
      ),
    );
  if (row) return row.ready;
  if (gameConfig !== undefined) {
    const parsed = typeof gameConfig === "string" ? JSON.parse(gameConfig) : gameConfig;
    return parsed?.audioMode === true ? 0 : null;
  }
  const [game] = await db.select({ config: schema.games.config }).from(schema.games).where(eq(schema.games.id, gameId));
  return game && JSON.parse(game.config).audioMode === true ? 0 : null;
}

export async function hasLiveAudioTrack(db: Pick<DrizzleDB,"select">,gameId:string) {
  const [track]=await db.select({id:schema.gameAudioTracks.id}).from(schema.gameAudioTracks).where(and(eq(schema.gameAudioTracks.gameId,gameId),eq(schema.gameAudioTracks.mode,"live"),eq(schema.gameAudioTracks.active,true)));
  return Boolean(track);
}

/**
 * Returns true when a completed game's audio publication frontier is settled
 * and safe to persist into S3 completed-game projections (`audio-*`,
 * `transcript`, `presentation`, `replay-frames-*`).
 * A selective/sparse (`coverage === "partial"`) track NEVER settles full-game audio.
 */
export async function isCompletedGameAudioSettled(
  db: Pick<DrizzleDB, "select">,
  game: { id: string; gameKind: string; config?: string | Record<string, unknown> },
): Promise<boolean> {
  const tracks = await db
    .select({
      mode: schema.gameAudioTracks.mode,
      coverage: schema.gameAudioTracks.coverage,
      status: schema.gameAudioTracks.status,
      active: schema.gameAudioTracks.active,
      readyEventSequence: schema.gameAudioTracks.readyEventSequence,
      throughEventSequence: schema.gameAudioTracks.throughEventSequence,
    })
    .from(schema.gameAudioTracks)
    .where(eq(schema.gameAudioTracks.gameId, game.id));

  if (tracks.some((t) => t.status === "queued" || t.status === "running")) {
    return false;
  }

  const active = tracks.find((t) => t.active);
  if (!active) {
    if (tracks.some((t) => t.coverage === "partial")) {
      return false;
    }
    const parsedConfig =
      typeof game.config === "string"
        ? (JSON.parse(game.config) as { audioMode?: boolean })
        : (game.config as { audioMode?: boolean } | undefined);
    return parsedConfig?.audioMode !== true;
  }

  if (active.coverage !== "full") {
    return false;
  }

  if (active.status !== "ready" || active.readyEventSequence < active.throughEventSequence) {
    return false;
  }

  if (active.mode === "live") {
    const [latest] = game.gameKind === "werewolf"
      ? await db
          .select({ maxSeq: sql<number | null>`max(${schema.werewolfEvents.sequence})` })
          .from(schema.werewolfEvents)
          .where(eq(schema.werewolfEvents.gameId, game.id))
      : await db
          .select({ maxSeq: sql<number | null>`max(${schema.gameEvents.sequence})` })
          .from(schema.gameEvents)
          .where(eq(schema.gameEvents.gameId, game.id));
    const latestSeq = Number(latest?.maxSeq ?? 0);
    if (active.readyEventSequence < latestSeq) {
      return false;
    }
  }

  return true;
}
