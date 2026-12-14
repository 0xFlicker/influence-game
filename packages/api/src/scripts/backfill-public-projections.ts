/**
 * Backfill / warm S3 public read projections for existing public seasons,
 * collections, championships, leaderboard, award definitions, completed public
 * games (entries, UUID indexes, settled replay/postgame views, opening-cast
 * Werewolf character pointers, and cover/scene visual artifact pointers), idle
 * public non-completed games (`waiting`/`cancelled` entries and card portraits
 * under `games/public-entries/*`), public agent images, voice samples, share
 * links, eligible public agents, and public players. The games pass also
 * invalidates completed and idle entries/views for non-catalog game kinds.
 *
 * Usage:
 *   bun run packages/api/src/scripts/backfill-public-projections.ts
 *   bun run packages/api/src/scripts/backfill-public-projections.ts --dry-run
 *   bun run packages/api/src/scripts/backfill-public-projections.ts --only=core,games,media,profiles,shares
 *   bun run packages/api/src/scripts/backfill-public-projections.ts --limit=100
 */

import { and, asc, eq, inArray, isNull, not } from "drizzle-orm";
import { PLAYER_VOICES } from "@influence/engine/voice-catalog";
import { voiceSampleId } from "../services/voice-samples.js";
import { loadSsmEnvironmentIfConfigured } from "../lib/ssm-env-bootstrap.js";
import { createDB, schema, type DrizzleDB } from "../db/index.js";
import { ordinaryGameFilter, publicGameFilter } from "../services/game-visibility.js";
import { readEpisodeCast, readEpisodePresentations } from "../services/episode-presentation.js";
import {
  addCompletedGameWarmCounts,
  createEmptyCompletedGameWarmCounts,
  warmCompletedGameProjections,
  warmIdlePublicNonCompletedGameProjections,
  type CompletedGameWarmCounts,
} from "../services/completed-game-projection-warmer.js";
import {
  activePublicProjectionStore,
  backfillPublicAgentArtworkSourceInStore,
  readPublicShareLinkProjection,
  refreshPublicProjectionsForTransition,
  writePublicAgentImagePointer,
  writeVoiceSamplePointer,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import {
  purgeCompletedGameViewProjections,
  purgePublicNonCompletedGameProjections,
  withGameProjectionLock,
} from "../services/public-game-projections.js";
import {
  refreshAgentProfileProjection,
  refreshPlayerProfileProjection,
} from "../services/public-profile-projections.js";

type BackfillSection = "core" | "games" | "media" | "profiles" | "shares";
const ALL_SECTIONS: readonly BackfillSection[] = ["core", "games", "media", "profiles", "shares"];

interface ParsedArgs {
  dryRun: boolean;
  sections: Set<BackfillSection>;
  limit?: number;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let dryRun = false;
  let sections = new Set<BackfillSection>(ALL_SECTIONS);
  let limit: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg.startsWith("--only=")) {
      const requested = arg
        .slice("--only=".length)
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      const next = new Set<BackfillSection>();
      for (const item of requested) {
        if (!ALL_SECTIONS.includes(item as BackfillSection)) {
          throw new Error(`Unknown --only section "${item}". Valid: ${ALL_SECTIONS.join(", ")}`);
        }
        next.add(item as BackfillSection);
      }
      if (next.size === 0) throw new Error("--only must specify at least one section");
      sections = next;
      continue;
    }
    if (arg.startsWith("--limit=")) {
      const parsed = Number.parseInt(arg.slice("--limit=".length), 10);
      if (!Number.isFinite(parsed) || parsed < 1) throw new Error(`Invalid --limit value: ${arg}`);
      limit = parsed;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return { dryRun, sections, ...(limit !== undefined ? { limit } : {}) };
}

export interface BackfillPublicProjectionsSummary {
  dryRun: boolean;
  sections: BackfillSection[];
  core: { updatedKeys: number; deletedKeys: number };
  games: CompletedGameWarmCounts & {
    examined: number;
    restricted: number;
    idlePublicExamined: number;
    idlePublicEntriesWritten: number;
    idlePublicViewsWritten: number;
    idlePublicCardPortraitMaps: number;
    failed: number;
  };
  media: { agentImages: number; voiceSamples: number; failed: number };
  shares: { examined: number; warmed: number; failed: number };
  profiles: { agentsExamined: number; agentsWarmed: number; playersExamined: number; playersWarmed: number; failed: number };
}

export async function runBackfillPublicProjections(
  db: DrizzleDB,
  options: {
    dryRun?: boolean;
    sections?: Set<BackfillSection>;
    limit?: number;
    store?: PublicProjectionStore;
  } = {},
): Promise<BackfillPublicProjectionsSummary> {
  const dryRun = options.dryRun ?? false;
  const sections = options.sections ?? new Set<BackfillSection>(ALL_SECTIONS);
  const store = options.store ?? activePublicProjectionStore();
  const storeOptions = { store };

  const summary: BackfillPublicProjectionsSummary = {
    dryRun,
    sections: [...sections],
    core: { updatedKeys: 0, deletedKeys: 0 },
    games: {
      ...createEmptyCompletedGameWarmCounts(),
      examined: 0,
      restricted: 0,
      idlePublicExamined: 0,
      idlePublicEntriesWritten: 0,
      idlePublicViewsWritten: 0,
      idlePublicCardPortraitMaps: 0,
      failed: 0,
    },
    media: { agentImages: 0, voiceSamples: 0, failed: 0 },
    shares: { examined: 0, warmed: 0, failed: 0 },
    profiles: { agentsExamined: 0, agentsWarmed: 0, playersExamined: 0, playersWarmed: 0, failed: 0 },
  };

  // 1. Core discovery, seasons, collections, championships, leaderboard, award definitions
  if (sections.has("core")) {
    if (!dryRun) {
      const result = await refreshPublicProjectionsForTransition(db, { kind: "all" }, storeOptions);
      summary.core.updatedKeys = result.updatedKeys.length;
      summary.core.deletedKeys = result.deletedKeys.length;
    }
  }

  // 2. Completed public games + idle public non-completed games (`waiting`/`cancelled`)
  if (sections.has("games")) {
    // A former public writer may already have cached these rows. Purge by
    // canonical ID and slug even when the old pointer is no longer readable.
    const restrictedQuery = db
      .select({ id: schema.games.id, slug: schema.games.slug })
      .from(schema.games)
      .where(not(ordinaryGameFilter()))
      .orderBy(asc(schema.games.id));
    const restricted = options.limit ? await restrictedQuery.limit(options.limit) : await restrictedQuery;
    summary.games.restricted = restricted.length;
    if (!dryRun) {
      for (const game of restricted) {
        await withGameProjectionLock(db, game.id, async () => {
          await purgeCompletedGameViewProjections(store, {
            gameId: game.id,
            gameSlug: game.slug,
            includeEntry: true,
          });
          await purgePublicNonCompletedGameProjections(store, {
            gameId: game.id,
            gameSlug: game.slug,
          });
        });
      }
    }
    const query = db
      .select()
      .from(schema.games)
      .where(and(eq(schema.games.status, "completed"), publicGameFilter()))
      .orderBy(asc(schema.games.createdAt), asc(schema.games.id));
    const completedGames = options.limit ? await query.limit(options.limit) : await query;
    summary.games.examined = completedGames.length;

    if (!dryRun && completedGames.length > 0) {
      const [episodes, castByGame] = await Promise.all([
        readEpisodePresentations(db, completedGames),
        readEpisodeCast(db, completedGames),
      ]);
      for (const game of completedGames) {
        try {
          const warmed = await warmCompletedGameProjections(db, game, {
            store,
            preloadedEpisode: episodes.get(game.id),
            preloadedCast: castByGame.get(game.id),
          });
          addCompletedGameWarmCounts(summary.games, warmed);
        } catch (error) {
          summary.games.failed += 1;
          console.warn(`[backfill-public-projections] Game ${game.slug} failed:`, error);
        }
      }
    }

    const idleQuery = db
      .select()
      .from(schema.games)
      .where(and(inArray(schema.games.status, ["waiting", "cancelled"]), publicGameFilter()))
      .orderBy(asc(schema.games.createdAt), asc(schema.games.id));
    const idlePublicGames = options.limit ? await idleQuery.limit(options.limit) : await idleQuery;
    summary.games.idlePublicExamined = idlePublicGames.length;

    if (!dryRun && idlePublicGames.length > 0) {
      const idleCastByGame = await readEpisodeCast(db, idlePublicGames);
      for (const game of idlePublicGames) {
        try {
          const warmed = await warmIdlePublicNonCompletedGameProjections(db, game, {
            store,
            preloadedCast: idleCastByGame.get(game.id),
          });
          if (warmed.entryWritten) summary.games.idlePublicEntriesWritten += 1;
          if (warmed.viewWritten) summary.games.idlePublicViewsWritten += 1;
          if (warmed.cardPortraitMapWritten) summary.games.idlePublicCardPortraitMaps += 1;
        } catch (error) {
          summary.games.failed += 1;
          console.warn(`[backfill-public-projections] Idle public game ${game.slug} failed:`, error);
        }
      }
    }
  }

  // 3. Public agent images & voice samples
  if (sections.has("media")) {
    const assetQuery = db
      .select({ hash: schema.agentContentAssets.hash, bytes: schema.agentContentAssets.bytes })
      .from(schema.agentContentAssets)
      .where(eq(schema.agentContentAssets.isPublic, true));
    const publicAssets = options.limit ? await assetQuery.limit(options.limit) : await assetQuery;
    if (!dryRun) {
      for (const asset of publicAssets) {
        try {
          if (asset.bytes && typeof asset.bytes === "object" && "storage" in asset.bytes && asset.bytes.storage === "private-payload-v1") {
            await writePublicAgentImagePointer(asset.hash, asset.bytes, storeOptions);
            summary.media.agentImages += 1;
          }
        } catch (error) {
          summary.media.failed += 1;
          console.warn(`[backfill-public-projections] Agent image ${asset.hash} failed:`, error);
        }
      }
    } else {
      summary.media.agentImages = publicAssets.length;
    }

    const sampleRows = await db
      .select({ id: schema.voiceSamples.id, status: schema.voiceSamples.status, audio: schema.voiceSamples.audio })
      .from(schema.voiceSamples)
      .where(eq(schema.voiceSamples.status, "ready"));
    const voiceBySampleId = new Map(
      PLAYER_VOICES.map((voice) => [voiceSampleId(voice.id), voice]),
    );
    for (const sample of sampleRows) {
      const voice = voiceBySampleId.get(sample.id);
      if (!voice) continue;
      if (dryRun) {
        summary.media.voiceSamples += 1;
        continue;
      }
      try {
        if (sample.audio && typeof sample.audio === "object" && "storage" in sample.audio && sample.audio.storage === "private-payload-v1") {
          await writeVoiceSamplePointer(voice.auditionVersion, voice.id, sample.audio, storeOptions);
          summary.media.voiceSamples += 1;
        }
      } catch (error) {
        summary.media.failed += 1;
        console.warn(`[backfill-public-projections] Voice sample ${sample.id} failed:`, error);
      }
    }
  }

  // 4. Share links
  if (sections.has("shares")) {
    const shareQuery = db
      .select({ code: schema.houseShareLinks.code })
      .from(schema.houseShareLinks);
    const links = options.limit ? await shareQuery.limit(options.limit) : await shareQuery;
    summary.shares.examined = links.length;
    if (!dryRun) {
      for (const link of links) {
        try {
          const result = await readPublicShareLinkProjection(db, link.code, storeOptions);
          if (result.link) summary.shares.warmed += 1;
        } catch (error) {
          summary.shares.failed += 1;
          console.warn(`[backfill-public-projections] Share link ${link.code} failed:`, error);
        }
      }
    }
  }

  // 5. Public agents (profile + artwork sources) and public players (by ID + handle pointer)
  if (sections.has("profiles")) {
    const agentQuery = db
      .select({ id: schema.agentProfiles.id })
      .from(schema.agentProfiles)
      .where(isNull(schema.agentProfiles.archivedAt));
    const agents = options.limit ? await agentQuery.limit(options.limit) : await agentQuery;
    summary.profiles.agentsExamined = agents.length;
    const now = new Date();
    if (!dryRun) {
      for (const agent of agents) {
        try {
          const outcome = await refreshAgentProfileProjection(db, store, agent.id, now);
          if (outcome.updatedKeys.length > 0) {
            await backfillPublicAgentArtworkSourceInStore(db, agent.id, storeOptions);
            summary.profiles.agentsWarmed += 1;
          }
        } catch (error) {
          summary.profiles.failed += 1;
          console.warn(`[backfill-public-projections] Agent ${agent.id} failed:`, error);
        }
      }
    }

    const userQuery = db
      .select({ id: schema.users.id, publicId: schema.users.publicId })
      .from(schema.users)
      .where(isNull(schema.users.deletedAt));
    const users = options.limit ? await userQuery.limit(options.limit) : await userQuery;
    summary.profiles.playersExamined = users.length;
    if (!dryRun) {
      for (const user of users) {
        try {
          const outcome = await refreshPlayerProfileProjection(
            db,
            store,
            { userId: user.id, userPublicId: user.publicId },
            now,
          );
          if (outcome.updatedKeys.length > 0) summary.profiles.playersWarmed += 1;
        } catch (error) {
          summary.profiles.failed += 1;
          console.warn(`[backfill-public-projections] Player ${user.publicId} failed:`, error);
        }
      }
    }
  }

  return summary;
}

if (import.meta.main) {
  await loadSsmEnvironmentIfConfigured();
  const args = parseArgs(process.argv.slice(2));
  const db = createDB();
  const summary = await runBackfillPublicProjections(db, args);
  console.log(JSON.stringify(summary, null, 2));
  const totalFailed =
    summary.games.failed
    + summary.media.failed
    + summary.shares.failed
    + summary.profiles.failed;
  process.exit(totalFailed > 0 ? 1 : 0);
}
