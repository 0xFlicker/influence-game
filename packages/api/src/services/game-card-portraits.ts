import { and, eq, inArray } from "drizzle-orm";
import sharp from "sharp";
import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import { schema, type DrizzleDB } from "../db/index.js";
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
import { readVisualProfileImage } from "./visual-game-assets.js";
import { readWerewolfCharacter } from "./werewolf-presentation.js";

export type CardPortraitGameIdentity = Pick<
  typeof schema.games.$inferSelect,
  "id" | "slug" | "seasonId" | "gameKind" | "status" | "hiddenAt" | "config"
>;

export async function renderGameCardPortraitPng(
  db: DrizzleDB,
  game: { id: string; gameKind: typeof schema.games.$inferSelect.gameKind; status: string },
  player: { id: string; name: string; avatarUrl: string | null; personaKey: string | null },
  kind: "portrait" | "cutout",
): Promise<Buffer | null> {
  if (!isOrdinaryGameKind(game.gameKind)) return null;
  if (kind === "portrait" && !player.avatarUrl && (game.gameKind !== "werewolf" || game.status === "waiting")) {
    return null;
  }
  if (kind === "cutout") {
    return readGameCardCutout(db, { ...game, gameKind: game.gameKind }, player.id);
  }
  const bytes = game.gameKind === "werewolf" && game.status !== "waiting"
    ? await readWerewolfCharacter(db, game.id, player.id)
    : await readVisualProfileImage(player.avatarUrl, { name: player.name, personaKey: player.personaKey ?? "" });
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
  for (const member of boundedCast) {
    for (const kind of ["portrait", "cutout"] as const) {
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

  const [originalSeatRows, originalCutoutSigById] = hasPendingCutout
    ? await Promise.all([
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
        readGameCardCutoutSourceSignatures(db, game, pendingIds),
      ])
    : [[], new Map<string, string>()];
  const originalSeatPersonaById = new Map(originalSeatRows.map((row) => [row.id, row.persona]));

  const nextEntries: Record<string, StoredPayload<Buffer> | null> = {};
  // Render sequentially inside the caller's already-held artwork permit so
  // sibling warming never multiplies concurrent image decoding/resizing beyond
  // the public artwork admission bound.
  for (const { member, kind, portraitKey } of pendingSlots) {
    try {
      const png = await renderGameCardPortraitPng(db, game, member, kind);
      nextEntries[portraitKey] = png ? await storeImage(png) : null;
    } catch {
      // Transient asset read error: leave uncached instead of pinning a false 404.
    }
  }

  if (Object.keys(nextEntries).length === 0) return false;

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
    const freshCast = ((await readEpisodeCast(tx, [freshGame])).get(game.id) ?? []).slice(0, 4);
    const freshCastById = new Map(freshCast.map((member) => [member.id, member]));
    const hasCutoutEntry = Object.keys(nextEntries).some((key) => key.startsWith("cutout:"));
    const [freshSeatRows, freshCutoutSigById] = hasCutoutEntry
      ? await Promise.all([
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
          readGameCardCutoutSourceSignatures(tx, freshGame, pendingIds),
        ])
      : [[], new Map<string, string>()];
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
        try {
          if (await renderGameCardPortraitPng(tx, freshGame, freshMember, kind)) continue;
        } catch {
          continue;
        }
      }
      merged[key] = value;
      changed = true;
    }

    return changed ? merged : null;
  };

  if (isCompletedPublic) {
    return mergeCompletedGameViewMapProjection<StoredPayload<Buffer> | null>(
      db,
      game,
      "card-portraits",
      mergeUnderLock,
      storeOptions,
    );
  }
  return mergePublicNonCompletedCardPortraitsProjection<StoredPayload<Buffer> | null>(
    db,
    game,
    mergeUnderLock,
    storeOptions,
  );
}
