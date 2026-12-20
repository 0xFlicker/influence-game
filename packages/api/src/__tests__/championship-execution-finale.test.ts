import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { schema } from "../db/index.js";
import { championshipFixture, policies } from "./championship-fixtures.js";
import { configureChampionshipDraft, lockChampionshipRoster } from "../services/championships.js";
import { activateChampionship, dispatchChampionshipMatch } from "../services/championship-dispatch.js";
import { championshipStandings, reconcileChampionshipResults } from "../services/championship-results.js";
import { prepareChampionshipAwards, deliverChampionshipAwards } from "../services/championship-awards.js";
import { reconcileSeasonAwards } from "../services/season-awards.js";
import { finalizeSeason } from "../services/seasons.js";
import { adoptInProgressDurableGamesOnStartup } from "../services/startup-durable-games.js";
import { abortAllGames, isGameRunning, startGame } from "../services/game-lifecycle.js";

afterEach(async () => {
  await abortAllGames();
  delete process.env.INFLUENCE_API_TEST_MOCK_RUNNER;
});

async function lockedFixture() {
  const fixture = await championshipFixture();
  await fixture.db.update(schema.seasons).set({ status: "closing" }).where(eq(schema.seasons.id, fixture.seasonId));
  await finalizeSeason(fixture.db, fixture.seasonId);
  await reconcileSeasonAwards(fixture.db, fixture.seasonId, fixture.actorId);
  await configureChampionshipDraft(fixture.db, fixture.event.id, { policies, startDate: "2026-12-01" });
  const locked = await lockChampionshipRoster(fixture.db, fixture.event.id, fixture.actorId, randomUUID());
  await activateChampionship(fixture.db, fixture.event.id, fixture.actorId, randomUUID());
  return { ...fixture, locked };
}

test("Influence finale starts with frozen inputs and the normal durable mock runner completes and settles", async () => {
  process.env.INFLUENCE_API_TEST_MOCK_RUNNER = "true";
  const { db, event, actorId } = await lockedFixture();
  await db.update(schema.agentProfiles).set({ personality: "Live edit", strategyStyle: "Live edit" }).where(eq(schema.agentProfiles.userId, actorId));
  expect((await dispatchChampionshipMatch(db, event.id, 17, "2026-12-16T00:00:00.000Z")).deferred).toBe(true);
  const [dispatched, duplicate] = await Promise.all([dispatchChampionshipMatch(db, event.id, 17, "2026-12-17T00:00:00.000Z"), dispatchChampionshipMatch(db, event.id, 17, "2026-12-17T00:00:00.000Z")]);
  expect(dispatched.gameId).toBe(duplicate.gameId);
  const gameId = dispatched.gameId!;
  const players = await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, gameId));
  expect(players).toHaveLength(8);
  expect(players.every(player => JSON.parse(player.persona).personality === "Frozen personality" && JSON.parse(player.persona).strategyHints === "Influence strategy")).toBe(true);
  const adopted = await adoptInProgressDurableGamesOnStartup(db, { isAlreadyRunning: isGameRunning, start: async input => {
    const result = await startGame(db, input.gameId, input.ownerEpoch);
    if (result.error) throw new Error(result.error);
  } });
  expect(adopted.adopted).toContain(gameId);
  const deadline = Date.now() + 100000;
  while (isGameRunning(gameId) && Date.now() < deadline) await Bun.sleep(20);
  const [game] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
  expect(game!.status).toBe("completed");
  await reconcileChampionshipResults(db, event.id);
  const standings = await championshipStandings(db, event.id);
  expect(standings!.influenceComplete).toBe(true);
  expect(standings!.influenceWinners).toHaveLength(1);
  await prepareChampionshipAwards(db, event.id); await deliverChampionshipAwards(db, event.id);
  expect((await db.select().from(schema.awardGrants)).filter(row => row.definitionCode === "season-0-influence-champion")).toHaveLength(1);
}, 120000);
