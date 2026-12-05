import { gameHref, gameReplayHref } from "@influence/engine/game-links";
import { eq } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import {
  claimDiscordAnnouncementLease, completeDiscordAnnouncement, readEligibleDiscordAnnouncementGame,
  suppressDiscordAnnouncementClaim, type DiscordAnnouncementClaim,
} from "./discord-announcement-jobs.js";
import { boundStartAnnouncementLabel, readDiscordAnnouncementRoster } from "./discord-announcement-roster.js";
import { readHouseGameResultsSummaryInTransaction } from "./house-game-results.js";

const publicOrigin = "https://thehouse.game";
const maxTurningPoints = 3;

/** Public display labels are input data, and only a bounded selection reaches the writer. */
function label(value: string) {
  return value.slice(0, 160);
}

async function readAnnouncementContext(db: DrizzleDB, claim: DiscordAnnouncementClaim) {
  return db.transaction(async tx => {
    const game = await readEligibleDiscordAnnouncementGame(tx, claim);
    if (!game) return { status: "suppressed" } as const;

    const basePath = game.gameKind === "werewolf" ? gameReplayHref(game.slug, undefined, "mystery")
      : claim.kind === "start" ? gameHref(game.slug) : gameReplayHref(game.slug);
    const url = publicOrigin + basePath;
    const [season] = game.seasonId ? await tx.select({ name: schema.seasons.name }).from(schema.seasons)
      .where(eq(schema.seasons.id, game.seasonId)) : [];
    if (claim.kind === "start") {
      const roster = await readDiscordAnnouncementRoster(tx, game);
      return { status: "ready", url, facts: { gameKind: game.gameKind,
        season: season ? boundStartAnnouncementLabel(season.name) : null, ...(roster && { roster }),
      } } as const;
    }
    const facts = { gameKind: game.gameKind, season: season ? label(season.name) : null };

    const result = await readHouseGameResultsSummaryInTransaction(tx, game.id);
    if (!result.ok) return { status: "unavailable" } as const;
    if (result.gameKind === "influence") {
      const { summary, eliminationOrder, jury } = result.results;
      if (!summary.winner) return { status: "unavailable" } as const;
      const outcome = {
        winner: label(summary.winner.name),
        juryVotes: jury.voteCounts.map(({ finalist, votes }) => ({ finalist: label(finalist.name), votes })),
      };
      const turningPoints = eliminationOrder.slice(-maxTurningPoints).map(({ round, player, source, method }) => ({
        kind: "elimination",
        round,
        player: label(player.name),
        source,
        method: method ? label(method) : null,
      }));
      return { status: "ready", url, facts: { ...facts, outcome, turningPoints } } as const;
    }

    const playerNames = new Map(result.results.players.map(player => [player.id, label(player.name)]));
    const outcome = { faction: result.results.outcome.faction, reason: result.results.outcome.reason };
    const turningPoints = result.results.rounds.map(point => {
      const ids = point.kind === "night" ? [point.eliminatedId, point.snipeKilledId] : [point.eliminatedId];
      return { kind: point.kind, day: point.day,
        eliminated: ids.flatMap(id => {
          const name = id ? playerNames.get(id) : undefined;
          return name ? [name] : [];
        }) };
    }).filter(point => point.eliminated.length > 0).slice(-maxTurningPoints);
    return { status: "ready", url, facts: { ...facts, outcome, turningPoints } } as const;
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function claimDiscordAnnouncement(db: DrizzleDB, channelId: string) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const claim = await claimDiscordAnnouncementLease(db, channelId);
    if (!claim) return null;

    let snapshot;
    try {
      snapshot = await readAnnouncementContext(db, claim);
    } catch (error) {
      await completeDiscordAnnouncement(db, { ...claim, outcome: "retry" });
      throw error;
    }
    if (snapshot.status === "suppressed") {
      await suppressDiscordAnnouncementClaim(db, claim);
      continue;
    }
    if (snapshot.status === "unavailable") {
      await completeDiscordAnnouncement(db, { ...claim, outcome: "failed" });
      console.warn(JSON.stringify({ event: "discord_announcement_recap_unavailable", jobId: claim.id }));
      continue;
    }
    const { gameId: _gameId, ...job } = claim;
    return { ...job, url: snapshot.url, facts: snapshot.facts };
  }
  return null;
}
